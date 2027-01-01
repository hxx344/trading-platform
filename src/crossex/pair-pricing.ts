// 浏览器与执行器共用的通用双腿定价与风险档位纯计算（零 node:* 依赖）。
import { pepeHedge, pepeOpeningIssue } from './pepe.ts';
import { validAsterQuote } from './aster-rules.ts';
import Decimal from '../vendor/decimal.mjs';
import type { Market, Quote, Rule, Tier } from './market.ts';
import { inwardPrice, limitOrderIssue, mainHyperliquidQuote } from './limit-orders.ts';
import { hasLimitOnlyLeg, limitOnlyVenue, makerSpreadNeedsFx, requiresSpreadValuation, MISSING_SPREAD_FX, pairModeIssue, koreaPair, usesGenericMarketHedge } from './pair.ts';
import { driftLimitPct, fundingDeadline, koreaCondition } from './korea.ts';
import {
  accountLevFor,
  accountMaxLevFor,
  accountPosFor,
  accountRisksFor,
  baseCoinOf,
  closeOrderSide,
  fxRateForCoin,
  isLegacyVenue,
  legacyKoruSymbol,
  openOrderSide,
  quoteCoinOf,
  resolveMakerLeg,
  resolvePair,
} from './pair.ts';
import { fokLimits, marketIssue, quoteErrors, riskHeld, type BalancePricing, type Margin, type Pricing } from './pricing.ts';
import { isMakerMode, type Account, type BalanceStrategy, type LegSpec, type PairConfig, type Plan } from './types.ts';

export const D = Decimal.clone({ precision: 64 });
const RESERVE_RATE = new D('0.00075');
const down = (v: Decimal, step: string) => v.div(step).floor().times(step);
const up = (v: Decimal, step: string) => v.div(step).ceil().times(step);

export function commonStep(a: string, b: string) {
  let x = new D(a), y = new D(b);
  while (y.gt(0)) [x, y] = [y, x.mod(y)];
  return new D(a).times(b).div(x);
}

function exitDepth(q: Quote, side: 'BUY' | 'SELL', slip: Decimal) {
  const buy = side === 'BUY';
  const bound = buy ? new D(q.ask!).times(slip.plus(1)) : new D(q.bid!).times(new D(1).minus(slip));
  let depth = new D(0);
  for (const [px, qty] of buy ? q.asks : q.bids) {
    if (buy ? bound.lt(px) : bound.gt(px)) break;
    depth = depth.plus(qty);
  }
  return down(D.min(depth, q.rule!.maxLimit), q.rule!.step);
}

interface Fill { value: Decimal; last: Decimal }
export function walkBook(levels: Quote['bids'], qty: Decimal): Fill | null {
  let left = qty, value = new D(0);
  for (const [price, shares] of levels) {
    const take = D.min(left, shares);
    value = value.plus(take.times(price));
    left = left.minus(take);
    if (left.isZero()) return { value, last: new D(price) };
  }
  return null;
}

export function pickTierForNotional(
  tiers: readonly Tier[],
  notional: Decimal,
): { tier: number; maxLeverage: string; maintenance: string; deduction: string } | null {
  for (let i = 0; i < tiers.length; i++) {
    const t = tiers[i]!;
    if (notional.lte(t.max)) {
      return { tier: i + 1, maxLeverage: t.leverage, maintenance: t.maintenance, deduction: t.deduction };
    }
  }
  return null;
}

export function requiredMarginForGenericLeg(params: {
  side: 'BUY' | 'SELL';
  markUsd: Decimal;
  limitUsd: Decimal;
  shares: Decimal;
  held: Decimal;
  leverage: Decimal;
  tiers: readonly Tier[];
  feeBps: string;
}): Decimal | null {
  if (!params.tiers.length || !params.leverage.gt(0) || params.shares.lt(0) || params.held.lt(0)) return null;
  const prior = params.held.times(params.markUsd);
  const mark = params.shares.times(params.markUsd);
  const total = prior.plus(mark);
  const prevTier = pickTierForNotional(params.tiers, prior);
  const currTier = pickTierForNotional(params.tiers, total);
  if (!prevTier || !currTier) return null;
  const posMM = (val: Decimal, t: { maintenance: string; deduction: string }) =>
    D.max(0, val.times(new D(t.maintenance).plus(RESERVE_RATE)).minus(t.deduction));
  const additionalMM = D.max(0, posMM(total, currTier).minus(posMM(prior, prevTier)));
  const order = params.shares.times(params.limitUsd);
  const orderIM = order.times(new D(1).div(params.leverage).plus(RESERVE_RATE.times(2)));
  const posIM = mark.times(new D(1).div(params.leverage).plus(RESERVE_RATE));
  const fee = order.times(D.max(RESERVE_RATE, new D(params.feeBps).div(10_000)));
  const loss = D.max(0, params.side === 'BUY' ? order.minus(mark) : mark.minus(order));
  return D.max(orderIM, D.max(posIM, additionalMM).plus(fee)).plus(loss);
}

/** 通用市价对冲腿保证金估算（BUY/SELL 对称支持：高价侧计入 IM/费用，低价或超买侧叠加滑点浮亏缓冲）。 */
export function requiredMarginForGenericMarketLeg(params: {
  side: 'BUY' | 'SELL';
  markUsd: Decimal;
  bestUsd: Decimal;
  refUsd: Decimal;
  shares: Decimal;
  held: Decimal;
  leverage: Decimal;
  tiers: readonly Tier[];
  feeBps: string;
  slippageBps: string;
}): Decimal | null {
  if (!params.tiers.length || !params.leverage.gt(0) || params.shares.lt(0) || params.held.lt(0)) return null;
  const prior = params.held.times(params.markUsd);
  const mark = params.shares.times(params.markUsd);
  const total = prior.plus(mark);
  const prevTier = pickTierForNotional(params.tiers, prior);
  const currTier = pickTierForNotional(params.tiers, total);
  if (!prevTier || !currTier) return null;
  const posMM = (val: Decimal, t: { maintenance: string; deduction: string }) =>
    D.max(0, val.times(new D(t.maintenance).plus(RESERVE_RATE)).minus(t.deduction));
  const additionalMM = D.max(0, posMM(total, currTier).minus(posMM(prior, prevTier)));
  const slip = new D(params.slippageBps).div(10_000);
  const highPxUsd = params.side === 'BUY'
    ? D.max(params.markUsd, params.bestUsd, params.refUsd.times(new D(1).plus(slip)))
    : D.max(params.markUsd, params.bestUsd, params.refUsd);
  const high = params.shares.times(highPxUsd);
  const orderIM = high.times(new D(1).div(params.leverage).plus(RESERVE_RATE.times(2)));
  const posIM = mark.times(new D(1).div(params.leverage).plus(RESERVE_RATE));
  const fee = high.times(D.max(RESERVE_RATE, new D(params.feeBps).div(10_000)));
  const loss = params.side === 'BUY'
    ? D.max(0, high.minus(mark))
    : D.max(0, mark.minus(params.shares.times(D.max(0, params.refUsd.times(new D(1).minus(slip))))));
  return D.max(orderIM, D.max(posIM, additionalMM).plus(fee)).plus(loss);
}

function legMargin(
  totalNotionalUsd: Decimal,
  addNotionalUsd: Decimal,
  limitNotionalUsd: Decimal,
  leverage: string,
  tiers: readonly Tier[],
  maxPosLev?: string | null,
): Margin | null {
  if (!tiers.length) return null;
  const lev = new D(leverage);
  if (!lev.gt(0)) return null;
  const picked = pickTierForNotional(tiers, totalNotionalUsd);
  if (!picked) return null;
  const maxLev = maxPosLev && new D(maxPosLev).gt(0)
    ? D.min(picked.maxLeverage, maxPosLev).toFixed()
    : picked.maxLeverage;
  const positionIM = totalNotionalUsd.times(new D(1).div(lev).plus(RESERVE_RATE));
  const rawMM = totalNotionalUsd.times(new D(picked.maintenance).plus(RESERVE_RATE)).minus(picked.deduction);
  const positionMM = D.max(0, rawMM);
  const orderIM = addNotionalUsd.gt(0)
    ? limitNotionalUsd.times(new D(1).div(lev).plus(RESERVE_RATE.times(2)))
    : new D(0);
  return {
    notional: totalNotionalUsd.toFixed(8),
    tier: picked.tier,
    maxLeverage: maxLev,
    leverage: lev.toFixed(),
    orderIM: orderIM.toFixed(8),
    positionIM: positionIM.toFixed(8),
    positionMM: positionMM.toFixed(8),
  };
}

function minQty(rule: Rule, price: Decimal, opening: boolean): Decimal {
  return opening && rule.minNotional !== null
    ? D.max(rule.min, new D(rule.minNotional).div(price))
    : new D(rule.min);
}

export function computeLegBTargetQty(
  pair: PairConfig,
  legAQty: Decimal,
  priceA: Decimal,
  priceB: Decimal,
  fxA: Decimal,
  fxB: Decimal,
  stepB: string,
): Decimal {
  if (pair.navQtyRatio || pair.indexQtyRatio || pair.ratioMode === 'qty') {
    return down(legAQty.times(pair.navQtyRatio ?? pair.indexQtyRatio ?? pair.ratio), stepB);
  }
  const notionalAUsd = legAQty.times(priceA).times(fxA);
  const targetBUsd = notionalAUsd.times(pair.ratio);
  return down(targetBUsd.div(priceB.times(fxB)), stepB);
}

export function computeLegATargetQty(
  pair: PairConfig,
  legBQty: Decimal,
  priceA: Decimal,
  priceB: Decimal,
  fxA: Decimal,
  fxB: Decimal,
  stepA: string,
): Decimal {
  if (pair.navQtyRatio || pair.indexQtyRatio || pair.ratioMode === 'qty') {
    return down(legBQty.div(pair.navQtyRatio ?? pair.indexQtyRatio ?? pair.ratio), stepA);
  }
  const notionalBUsd = legBQty.times(priceB).times(fxB);
  const targetAUsd = notionalBUsd.div(pair.ratio);
  return down(targetAUsd.div(priceA.times(fxA)), stepA);
}

export function estimatePairBatchUsd(
  pair: PairConfig,
  legAQty: string | Decimal,
  priceA: string | null | undefined,
  priceB: string | null | undefined,
  fxA: string | null | undefined,
  fxB: string | null | undefined,
): number | null {
  if (!fxA || !fxB || !priceA || !priceB) return null;
  try {
    const pA = new D(priceA), pB = new D(priceB), qA = new D(legAQty);
    if (!pA.gt(0) || !pB.gt(0) || !qA.gt(0)) return null;
    const estA = qA.times(pA).times(fxA);
    const estB = !pair.navQtyRatio && !pair.indexQtyRatio && pair.ratioMode === 'notional'
      ? estA.times(pair.ratio)
      : qA.times(pair.navQtyRatio ?? pair.indexQtyRatio ?? pair.ratio).times(pB).times(fxB);
    // 同标的同计价币 1:1 双向对冲组合按单边名义额计一次（与 legacy makerLeg='A' 及 l205-wiring 口径一致，防双扣 2×）。
    const sameUnderlying1x = pair.ratioMode === 'qty'
      && baseCoinOf(pair.legA.symbol) === baseCoinOf(pair.legB.symbol)
      && quoteCoinOf(pair.legA.symbol) === quoteCoinOf(pair.legB.symbol)
      && pair.legA.side !== pair.legB.side
      && new D(pair.ratio).eq(1);
    const combined = sameUnderlying1x || pepeHedge(pair) ? D.max(estA, estB) : estA.plus(estB);
    const total = Number(combined.toFixed(2));
    return Number.isFinite(total) && total > 0 ? total : null;
  } catch {
    return null;
  }
}

// 主腿步长 × 配比与对冲腿步长的最小公倍数，再折回主腿单位。
export function pairStep(pair: PairConfig, a: string, b?: string) {
  if (pair.ratioMode !== 'qty' || !b) return a;
  let x = new D(a).times(pair.ratio), y = new D(b);
  while (y.gt(0)) [x, y] = [y, x.mod(y)];
  return new D(a).times(b).div(x).toFixed();
}

export function qtyForPairAmount(
  market: Market,
  pair: PairConfig,
  amountUsd: string,
  assetPrices?: Readonly<Record<string, string>>,
): string | null {
  const { gate: qA } = market;
  if (!qA.rule || !qA.mark || !/^\d{1,18}(?:\.\d{1,24})?$/.test(amountUsd)) return null;
  const fxA = fxRateForCoin(quoteCoinOf(pair.legA.symbol), assetPrices);
  if (!fxA) return null;
  const qty = down(new D(amountUsd).div(new D(qA.mark).times(fxA)), pairStep(pair, qA.rule.step, market.short.rule?.step));
  return qty.gt(0) && qty.isFinite() ? qty.toFixed() : null;
}

type PairPricing = Pricing & { tailMinimum?: { leg: 'A' | 'B'; qty: string; minimum: string } };

export function computePairPricing(
  market: Market,
  plan: Plan,
  account: Account | null,
  ownedMap: Readonly<Record<string, string>>,
  now: number,
  done = '0',
  restingMakerPrice?: string,
): PairPricing {
  const pair = resolvePair(plan);
  const { legA, legB } = pair;
  const sizes = pepeHedge(pair);
  const { gate: qA, short: qB } = market;
  const opening = plan.action === 'open';
  const makerMode = isMakerMode(plan.mode);
  const makerLeg = resolveMakerLeg(plan);
  const qMaker = makerLeg === 'A' ? qA : qB;
  const labelA = `${legA.venue} ${baseCoinOf(legA.symbol) ?? legA.symbol}`;
  const labelB = `${legB.venue} ${baseCoinOf(legB.symbol) ?? legB.symbol}`;
  const makerLabel = makerLeg === 'A' ? labelA : labelB;

  const expiresAt = Math.min(
    opening && koreaPair(pair) && (plan.korea?.maxCarryBps != null || plan.korea?.minEdgeBps != null)
      ? fundingDeadline(market) : Infinity,
    qA.at + 6000, qA.ruleAt + 30_000, qA.markAt + 12_000, opening ? qA.capacityAt + 6000 : Infinity,
    qB.at + 6000, qB.ruleAt + 30_000, qB.markAt + 12_000, opening ? qB.capacityAt + 6000 : Infinity,
    account ? account.at + 6000 : Infinity,
  );
  const result: PairPricing = {
    errors: [], waitForSpread: false, expiresAt,
    next: '0', batches: null, step: qA.rule?.step ?? null,
    gateLimit: null, shortLimit: null, shortEstimate: null, worstBps: null,
    open: null, close: null, gate: null, short: null,
    orderIM: null, positionIM: null, positionMM: null, requiredMargin: null,
    roundTripFee: null, roundTripPnl: null, dividendPnl: '0',
  };

  const modeIssue = pairModeIssue(pair, plan.mode, plan.makerLeg, plan.dividendMandate, plan.hedgeOrderType);
  if (modeIssue) result.errors.push(modeIssue);
  const marketHedge = usesGenericMarketHedge(plan);
  const marketHedgeA = marketHedge && makerLeg === 'B';
  const marketHedgeB = marketHedge && makerLeg === 'A';
  const unitIssue = opening && pepeOpeningIssue(pair);
  if (unitIssue) result.errors.push(unitIssue);
  if ((sizes || hasLimitOnlyLeg(pair)) && (qA.symbol !== legA.symbol || qA.venue !== legA.venue ||
      qB.symbol !== legB.symbol || qB.venue !== legB.venue)) result.errors.push('盘口与所选合约不匹配');
  if (plan.dividendMandate?.nativeA && qA.bookSpec?.native !== plan.dividendMandate.nativeA)
    result.errors.push('原生合约与除息授权不一致');
  quoteErrors(qA, now, opening, result, labelA);
  quoteErrors(qB, now, opening, result, labelB);
  if (result.errors.length) return result;
  if (Math.abs(qA.at - qB.at) > 2000) {
    marketIssue(result, '两腿盘口时间差超过 2 秒');
    return result;
  }
  if (plan.mode === 'rpi' && qMaker.rule && qMaker.rule.supportRpi !== true) {
    result.errors.push(`${makerLabel} 不支持 RPI 挂单，请切换挂单腿或改选普通 Maker / 双 FOK`);
  }
  const quoteCoinA = quoteCoinOf(legA.symbol);
  const quoteCoinB = quoteCoinOf(legB.symbol);
  const fxAStr = fxRateForCoin(quoteCoinA, account?.assetPrices);
  const fxBStr = fxRateForCoin(quoteCoinB, account?.assetPrices);
  if (makerMode && (!fxAStr || !fxBStr) && makerSpreadNeedsFx(pair)) {
    result.errors.push(MISSING_SPREAD_FX);
    return result;
  }
  if (opening && (!fxAStr || !fxBStr)) {
    const missing = !fxAStr ? quoteCoinA : quoteCoinB;
    result.errors.push(`缺少 ${missing ?? '计价币'} 折 USD 实时估值，无法安全折算开仓金额（请先连接账户或刷新）`);
  }
  const fxA = fxAStr ? new D(fxAStr) : null;
  const fxB = fxBStr ? new D(fxBStr) : null;

  if (!qA.rule || !qB.rule || !qA.mark || !qB.mark || !qA.bid || !qA.ask || !qB.bid || !qB.ask) {
    return result;
  }

  const remaining = new D(plan.qty).minus(done);
  const slice = new D(plan.slice);
  const step = pairStep(pair, qA.rule.step, qB.rule.step);
  result.step = step;
  if (!remaining.gt(0) || !slice.gt(0) || !remaining.mod(step).isZero() || !slice.mod(step).isZero()) {
    result.errors.push(`每批与剩余主腿数量须为 ${step} 的正整数倍`);
    return result;
  }

  const sideA = opening ? openOrderSide(legA.side) : closeOrderSide(legA.side);
  const sideB = opening ? openOrderSide(legB.side) : closeOrderSide(legB.side);
  const refPriceA = new D(sideA === 'BUY' ? qA.ask : qA.bid);
  const refPriceB = new D(sideB === 'BUY' ? qB.ask : qB.bid);
  const passiveMakerA = sideA === 'BUY'
    ? D.min(up(new D(qA.bid), qA.rule.tick), down(new D(qA.ask).minus(qA.rule.tick), qA.rule.tick))
    : D.max(down(new D(qA.ask), qA.rule.tick), up(new D(qA.bid).plus(qA.rule.tick), qA.rule.tick));
  const passiveMakerB = sideB === 'BUY'
    ? D.min(up(new D(qB.bid), qB.rule.tick), down(new D(qB.ask).minus(qB.rule.tick), qB.rule.tick))
    : D.max(down(new D(qB.ask), qB.rule.tick), up(new D(qB.bid).plus(qB.rule.tick), qB.rule.tick));

  const slip = new D(plan.slippageBps).div(10_000);
  let limitA = sideA === 'BUY'
    ? down(new D(qA.ask).times(new D(1).plus(slip)), qA.rule.tick)
    : up(new D(qA.bid).times(new D(1).minus(slip)), qA.rule.tick);
  let limitB = sideB === 'BUY'
    ? down(new D(qB.ask).times(new D(1).plus(slip)), qB.rule.tick)
    : up(new D(qB.bid).times(new D(1).minus(slip)), qB.rule.tick);
  const bound = opening && plan.dividendMandate?.confirmed;
  if (bound) {
    limitA = sideA === 'BUY' ? D.min(limitA, bound.limitA) : D.max(limitA, bound.limitA);
    limitB = sideB === 'BUY' ? D.min(limitB, bound.limitB) : D.max(limitB, bound.limitB);
    if (!limitA.mod(qA.rule.tick).isZero() || !limitB.mod(qB.rule.tick).isZero())
      result.errors.push('确认后价格步长已变更');
  }
  limitA = inwardPrice(qA, limitA, sideA === 'BUY');
  limitB = inwardPrice(qB, limitB, sideB === 'BUY');
  if ((!makerMode || makerLeg === 'B') && !limitA.gt(0)) {
    result.errors.push(`${labelA} 无法按当前滑点生成有效限价`);
    return result;
  }
  if ((!makerMode || makerLeg === 'A') && !limitB.gt(0)) {
    result.errors.push(`${labelB} 无法按当前滑点生成有效限价`);
    return result;
  }
  const effFxA = fxA ?? new D(1);
  const effFxB = fxB ?? new D(1);
  const spreadRatio = new D(1).plus(new D(plan.spreadBps).div(10_000));
  const clampMakerPx = (
    makerSide: 'BUY' | 'SELL', passiveMaker: Decimal, makerTick: string,
    oppSide: 'BUY' | 'SELL', oppLast: Decimal | null, oppTick: string,
    fxOpp: Decimal, fxMaker: Decimal,
  ): Decimal => {
    if (!oppLast) return passiveMaker;
    const hedgeLast = (oppSide === 'SELL' ? down : up)(oppLast, oppTick);
    const hedgeInMaker = hedgeLast.times(fxOpp).div(fxMaker);
    const comparable = sizes ? (makerLeg === 'A' ? hedgeInMaker.mul(sizes.a).div(sizes.b) : hedgeInMaker.mul(sizes.b).div(sizes.a)) : hedgeInMaker;
    return makerSide === 'BUY'
      ? (spreadRatio.gt(0) ? D.min(passiveMaker, down(comparable.div(spreadRatio), makerTick)) : passiveMaker)
      : D.max(passiveMaker, up(comparable.times(spreadRatio), makerTick));
  };
  let preClampedMakerA = passiveMakerA;
  let preClampedMakerB = passiveMakerB;
  if (opening && makerMode && pair.ratioMode === 'qty' && sideA !== sideB) {
    const estA = D.min(remaining, slice);
    if (makerLeg === 'A') {
      const estB = computeLegBTargetQty(pair, estA, new D(qA.mark), new D(qB.mark), effFxA, effFxB, qB.rule.step);
      const levelsOppB = sideB === 'BUY' ? qB.asks : qB.bids;
      const estFillB = estB.gt(0) ? walkBook(levelsOppB, estB) : null;
      const estOppLastB = estFillB
        ? estFillB.last
        : (levelsOppB.length ? new D(levelsOppB[levelsOppB.length - 1]![0]) : new D(sideB === 'BUY' ? qB.ask : qB.bid));
      preClampedMakerA = clampMakerPx(sideA, passiveMakerA, qA.rule.tick, sideB, estOppLastB, qB.rule.tick, effFxB, effFxA);
    } else {
      const levelsOppA = sideA === 'BUY' ? qA.asks : qA.bids;
      const estFillA = estA.gt(0) ? walkBook(levelsOppA, estA) : null;
      const estOppLastA = estFillA
        ? estFillA.last
        : (levelsOppA.length ? new D(levelsOppA[levelsOppA.length - 1]![0]) : new D(sideA === 'BUY' ? qA.ask : qA.bid));
      preClampedMakerB = clampMakerPx(sideB, passiveMakerB, qB.rule.tick, sideA, estOppLastA, qA.rule.tick, effFxA, effFxB);
    }
  }
  preClampedMakerA = inwardPrice(qA, preClampedMakerA, sideA === 'BUY');
  preClampedMakerB = inwardPrice(qB, preClampedMakerB, sideB === 'BUY');
  const takerMinPxA = marketHedgeA
    ? D.min(new D(qA.mark), refPriceA, limitA)
    : (sideA === 'BUY' ? D.min(limitA, new D(qA.ask)) : limitA);
  const takerMinPxB = marketHedgeB
    ? D.min(new D(qB.mark), refPriceB, limitB)
    : (sideB === 'BUY' ? D.min(limitB, new D(qB.ask)) : limitB);
  const effMinPriceA = opening
    ? (makerMode && makerLeg === 'A'
      ? (preClampedMakerA.gt(0) ? D.min(refPriceA, preClampedMakerA) : refPriceA)
      : takerMinPxA)
    : refPriceA;
  const effMinPriceB = opening
    ? (makerMode && makerLeg === 'B'
      ? (preClampedMakerB.gt(0) ? D.min(refPriceB, preClampedMakerB) : refPriceB)
      : takerMinPxB)
    : refPriceB;
  const minA = up(minQty(qA.rule, effMinPriceA, opening), qA.rule.step);
  const minB = up(minQty(qB.rule, effMinPriceB, opening), qB.rule.step);
  const ownedA = new D(ownedMap[legA.symbol] ?? '0').abs();
  const ownedB = new D(ownedMap[legB.symbol] ?? '0').abs();
  let minAFromB = new D(0);
  if ((opening && (pair.navQtyRatio || pair.indexQtyRatio)) || pair.ratioMode === 'qty') {
    minAFromB = up(minB.div(pair.navQtyRatio ?? pair.indexQtyRatio ?? pair.ratio), qA.rule.step);
  } else if (opening && fxA && fxB && new D(qA.mark).gt(0) && new D(qB.mark).gt(0)) {
    let est = up(minB.times(qB.mark).times(fxB).div(new D(qA.mark).times(fxA).times(pair.ratio)), qA.rule.step);
    if (computeLegBTargetQty(pair, est, new D(qA.mark), new D(qB.mark), fxA, fxB, qB.rule.step).lt(minB)) {
      est = est.plus(qA.rule.step);
    }
    minAFromB = est;
  } else if (!opening && ownedA.gt(0) && ownedB.gt(0) && ownedB.gte(minB)) {
    minAFromB = D.min(ownedA, up(minB.times(ownedA).div(ownedB), qA.rule.step));
  }
  // L227: 分批预留同时满足主腿与对冲腿最小委托量，避免末批低于对冲腿起订量卡死。
  let count = remaining.div(slice).ceil();
  let nextA: Decimal, exitB: Decimal | undefined;
  if (plan.dividendMandate && !opening) {
    // 双腿分别预留余批最小量与最大量，按本批实际归属取整。3:2 的两批可以是 2:1、1:1。
    const exitSlip = new D(plan.slippageBps).div(10000);
    const equal = pair.ratioMode === 'qty';
    const stepB = equal ? step : qB.rule.step;
    const capA = down(D.min(slice, exitDepth(qA, sideA, exitSlip)), step);
    const capB = down(exitDepth(qB, sideB, exitSlip), stepB);
    const lowA = up(equal ? D.max(minA, minB) : minA, step), lowB = equal ? lowA : up(minB, stepB);
    if (!ownedA.eq(remaining) || !ownedB.gt(0) || !ownedB.mod(stepB).isZero() ||
      (equal && (!ownedA.eq(ownedB) || !new D(pair.ratio).eq(1))) || !capA.gt(0) || !capB.gt(0)) {
      result.errors.push('除息退出归属、深度或共同步长不足');
      return result;
    }
    count = D.max(remaining.div(capA).ceil(), ownedB.div(capB).ceil());
    if (count.gt(Number.MAX_SAFE_INTEGER) || lowA.mul(count).gt(remaining) || lowB.mul(count).gt(ownedB)) {
      result.errors.push('除息退出无法为余批保留双腿最小量');
      return result;
    }
    const rest = count.minus(1);
    const maxB = D.min(capB, ownedB.minus(lowB.mul(rest)));
    // floor(B * a / A) <= maxB，先乘后除，避免整数边界舍入到下一档或零。
    const byB = up(maxB.plus(stepB).mul(remaining).div(ownedB), step).minus(step);
    nextA = D.min(capA, remaining.minus(lowA.mul(rest)), byB);
    const floorB = down(ownedB.mul(nextA).div(remaining), stepB);
    exitB = D.max(lowB, ownedB.minus(capB.mul(rest)), floorB);
    if (nextA.lt(lowA) || remaining.minus(nextA).gt(capA.mul(rest)) || exitB.gt(maxB) || (equal && !nextA.eq(exitB))) {
      result.errors.push('除息退出无法在当前双腿上限和步长内配对');
      return result;
    }
  } else {
    const effMinA = up(D.max(minA, minAFromB), step);
    if (count.times(effMinA).gt(remaining) || count.gt(Number.MAX_SAFE_INTEGER)) {
      if (count.eq(1) && new D(done).gt(0) && !result.errors.length) {
        result.tailMinimum = { leg: 'A', qty: remaining.toFixed(), minimum: effMinA.toFixed() };
      }
      result.errors.push(`无法按每批上限拆分，主腿每批至少 ${effMinA.toFixed()} 股（含双腿最小量与最低名义额）`);
      return result;
    }
    nextA = D.min(slice, remaining.minus(count.minus(1).times(effMinA)));
  }
  result.batches = count.toNumber();
  result.next = nextA.toFixed();
  if (marketHedgeA) {
    if (!new D(qA.rule.maxMarket).gt(0)) {
      result.errors.push(`${labelA} 当前合约不支持市价单或缺少市价上限`);
    } else if (nextA.gt(qA.rule.maxMarket)) {
      result.errors.push(`${labelA} 单笔超过市价上限 ${qA.rule.maxMarket}，请调低每批数量`);
    }
  } else if (nextA.gt(qA.rule.maxLimit)) {
    result.errors.push(`主腿单笔超过限价上限 ${qA.rule.maxLimit}`);
  }

  let nextB: Decimal;
  if (opening) {
    if (pair.ratioMode !== 'qty' && (!fxA || !fxB)) {
      result.errors.push('缺少计价币汇率，无法计算对冲腿数量');
      return result;
    }
    nextB = computeLegBTargetQty(pair, nextA, new D(qA.mark), new D(qB.mark), fxA ?? new D(1), fxB ?? new D(1), qB.rule.step);
  } else {
    if (exitB) nextB = exitB;
    else if (ownedA.gt(0) && ownedB.gt(0)) {
      nextB = nextA.gte(ownedA) ? ownedB : down(ownedB.times(nextA).div(ownedA), qB.rule.step);
    } else if (fxA && fxB) {
      nextB = computeLegBTargetQty(pair, nextA, new D(qA.mark), new D(qB.mark), fxA, fxB, qB.rule.step);
    } else if (pair.ratioMode === 'qty') {
      nextB = computeLegBTargetQty(pair, nextA, new D(qA.mark), new D(qB.mark), new D(1), new D(1), qB.rule.step);
    } else {
      nextB = new D(0);
    }
  }
  result.nextB = nextB.toFixed();
  const minBRaw = minQty(qB.rule, effMinPriceB, opening);
  if (nextB.lt(minBRaw)) {
    if (count.eq(1) && new D(done).gt(0) && !result.errors.length) {
      result.tailMinimum = { leg: 'B', qty: nextB.toFixed(), minimum: minB.toFixed() };
    }
    result.errors.push(`${labelB} 计算量 ${nextB.toFixed()} 低于最小下单量 ${minBRaw.toFixed()}，请适当增大本批金额`);
  }
  if (marketHedgeB) {
    if (!new D(qB.rule.maxMarket).gt(0)) {
      result.errors.push(`${labelB} 当前合约不支持市价单或缺少市价上限`);
    } else if (nextB.gt(qB.rule.maxMarket)) {
      result.errors.push(`${labelB} 单笔超过市价上限 ${qB.rule.maxMarket}，请调低每批数量`);
    }
  } else if (nextB.gt(qB.rule.maxLimit)) {
    result.errors.push(`${labelB} 单笔超过限价上限 ${qB.rule.maxLimit}，请调低每批数量`);
  }

  const levelsA = sideA === 'BUY' ? qA.asks : qA.bids;
  const levelsB = sideB === 'BUY' ? qB.asks : qB.bids;
  const fillA = walkBook(levelsA, nextA);
  const fillB = nextB.gt(0) ? walkBook(levelsB, nextB) : null;
  if (!fillA) marketIssue(result, `${labelA} 盘口深度不足以覆盖 ${nextA.toFixed()} 股`);
  if (!fillB && nextB.gt(0)) marketIssue(result, `${labelB} 盘口深度不足以覆盖 ${nextB.toFixed()} 股`);

  if (bound && !nextB.eq(bound.qtyB)) {
    result.errors.push('对冲数量与确认预览不符');
  }
  let finalMakerPxA = passiveMakerA;
  let finalMakerPxB = passiveMakerB;
  if (makerMode && pair.ratioMode === 'qty' && sideA !== sideB) {
    if (makerLeg === 'A' && fillB) {
      finalMakerPxA = clampMakerPx(sideA, passiveMakerA, qA.rule.tick, sideB, fillB.last, qB.rule.tick, effFxB, effFxA);
    } else if (makerLeg === 'B' && fillA) {
      finalMakerPxB = clampMakerPx(sideB, passiveMakerB, qB.rule.tick, sideA, fillA.last, qA.rule.tick, effFxA, effFxB);
    }
  }

  // 仅在挂单观察期复核原价。先执行原有对冲末档与价差约束，只能收紧，后续档位、保证金等按该价重算。
  if (restingMakerPrice && opening && plan.mode === 'maker') {
    const px = new D(restingMakerPrice);
    if (makerLeg === 'A') finalMakerPxA = sideA === 'BUY' ? D.min(px, finalMakerPxA) : D.max(px, finalMakerPxA);
    else finalMakerPxB = sideB === 'BUY' ? D.min(px, finalMakerPxB) : D.max(px, finalMakerPxB);
  }
  finalMakerPxA = inwardPrice(qA, finalMakerPxA, sideA === 'BUY');
  finalMakerPxB = inwardPrice(qB, finalMakerPxB, sideB === 'BUY');
  if (makerMode && makerLeg === 'A') {
    if (finalMakerPxA.gt(0)) {
      result.gateLimit = finalMakerPxA.toFixed();
      const finalMinA = up(minQty(qA.rule, D.min(refPriceA, finalMakerPxA), opening), qA.rule.step);
      const finalEffMinA = up(D.max(finalMinA, minAFromB), step);
      if (opening && (nextA.lt(minQty(qA.rule, finalMakerPxA, true)) || count.times(finalEffMinA).gt(remaining))) {
        result.errors.push(`${labelA} 夹紧挂单价后低于最低名义额要求，请增大每批股数`);
      }
    } else {
      result.errors.push(`${labelA} 无法计算安全 Maker 挂单价`);
    }
    result.shortLimit = marketHedgeB ? null : limitB.toFixed();
    result.shortEstimate = fillB?.last.toFixed() ?? null;
  } else if (makerMode && makerLeg === 'B') {
    result.gateLimit = marketHedgeA ? null : limitA.toFixed();
    if (finalMakerPxB.gt(0)) {
      result.shortLimit = finalMakerPxB.toFixed();
      const finalMinB = up(minQty(qB.rule, D.min(refPriceB, finalMakerPxB), opening), qB.rule.step);
      const finalMinAFromB = pair.ratioMode === 'qty' || (opening && (pair.navQtyRatio || pair.indexQtyRatio))
        ? up(finalMinB.div(pair.navQtyRatio ?? pair.indexQtyRatio ?? pair.ratio), qA.rule.step)
        : minAFromB;
      const finalEffMinA = up(D.max(minA, finalMinAFromB), step);
      if (opening && (nextB.lt(minQty(qB.rule, finalMakerPxB, true)) || count.times(finalEffMinA).gt(remaining))) {
        result.errors.push(`${labelB} 夹紧挂单价后低于最低名义额要求，请增大每批股数`);
      }
    } else {
      result.errors.push(`${labelB} 无法计算安全 Maker 挂单价`);
    }
    result.shortEstimate = fillA?.last.toFixed() ?? null;
  } else {
    result.gateLimit = limitA.toFixed();
    result.shortLimit = limitB.toFixed();
    result.shortEstimate = fillB?.last.toFixed() ?? null;
  }

  // FOK 限价按每 PEPE 的末档与 tick 分配价差余量，再转回各腿的原始价格。
  let spreadIssue: string | undefined;
  if (sizes && !makerMode && fillA && fillB) {
    if (result.errors.length) return result;
    const a = { last: fillA.last.div(sizes.a), tick: new D(qA.rule.tick).div(sizes.a).toFixed(), limit: limitA.div(sizes.a) };
    const b = { last: fillB.last.div(sizes.b), tick: new D(qB.rule.tick).div(sizes.b).toFixed(), limit: limitB.div(sizes.b) };
    const [buy, sell] = sideA === 'BUY' ? [a, b] : [b, a];
    const below = fokLimits(result, { action: sideA === 'BUY' ? 'open' : 'close', spreadBps: plan.spreadBps },
      buy, sell, buy.tick, sell.tick, buy.limit, sell.limit);
    if (result.errors.length) return result;
    result.gateLimit = new D(result.gateLimit!).times(sizes.a).toFixed();
    result.shortLimit = new D(result.shortLimit!).times(sizes.b).toFixed();
    if (below) spreadIssue = `末档价差 ${result.worstBps} bp 低于目标 ${plan.spreadBps} bp`;
  }

  for (const [q, qty, limit] of [[qA, nextA, result.gateLimit], [qB, nextB, result.shortLimit]] as const) {
    if (limit && !(q === qA && plan.dividendMandate?.nativeA && q.bookSpec?.native === plan.dividendMandate.nativeA && plan.dividendMandate.nativeA.startsWith('xyz:'))) {
      const issue = limitOrderIssue(q, qty.toFixed(), limit, !opening, q === qA ? sideA : sideB);
      if (issue) result.errors.push(issue);
    }
  }

  if ((!makerMode || makerLeg === 'B') && fillA) {
    const reqA = sideA === 'BUY' ? up(fillA.last, qA.rule.tick) : down(fillA.last, qA.rule.tick);
    if (sideA === 'BUY' ? reqA.gt(limitA) : reqA.lt(limitA)) {
      marketIssue(result, `${labelA} 吃单滑点超出 ${plan.slippageBps} bp 上限`);
    }
  }
  if ((!makerMode || makerLeg === 'A') && fillB) {
    const reqB = sideB === 'BUY' ? up(fillB.last, qB.rule.tick) : down(fillB.last, qB.rule.tick);
    if (sideB === 'BUY' ? reqB.gt(limitB) : reqB.lt(limitB)) {
      marketIssue(result, `${labelB} 吃单滑点超出 ${plan.slippageBps} bp 上限`);
    }
  }

  if (pair.ratioMode === 'qty' && fillA && fillB && ((fxA && fxB) || !requiresSpreadValuation(pair))) {
    const pxA = makerMode && makerLeg === 'A' && finalMakerPxA.gt(0) ? finalMakerPxA : fillA.value.div(nextA);
    const pxB = makerMode && makerLeg === 'B' && finalMakerPxB.gt(0) ? finalMakerPxB : fillB.value.div(nextB);
    const unitAUsd = pxA.times(effFxA).div(sizes?.a ?? 1);
    const unitBUsd = pxB.times(effFxB).div(sizes?.b ?? 1);
    const matched = sizes ? D.min(nextA.mul(sizes.a), nextB.mul(sizes.b)) : D.min(nextA, nextB);
    const notAUsd = pxA.times(nextA).times(effFxA);
    const notBUsd = pxB.times(nextB).times(effFxB);
    const feeTotal = notAUsd.plus(notBUsd).times(plan.feeBps).div(10_000);
    if (sideA !== sideB) {
      const sellUnit = sideA === 'SELL' ? unitAUsd : unitBUsd;
      const buyUnit = sideA === 'BUY' ? unitAUsd : unitBUsd;
      const spread = sellUnit.minus(buyUnit).times(10_000).div(buyUnit);
      if (!sizes || makerMode) result.worstBps = spread.toFixed(4);
      if (!makerMode && !sizes && spread.lt(plan.spreadBps)) {
        spreadIssue = `当前价差 ${spread.toFixed(2)} bp 低于目标 ${plan.spreadBps} bp`;
      }
      const gross = sellUnit.minus(buyUnit).times(matched);
      const activeTrade = {
        gateVwap: pxA.toFixed(sizes ? 12 : 8),
        shortVwap: pxB.toFixed(sizes ? 12 : 8),
        spreadBps: spread.toFixed(4),
        gross: gross.toFixed(4),
        fee: feeTotal.toFixed(4),
      };
      const oppFillA = walkBook(sideA === 'BUY' ? qA.bids : qA.asks, nextA);
      const oppFillB = walkBook(sideB === 'BUY' ? qB.bids : qB.asks, nextB);
      let oppTrade: Pricing['close'] = null;
      if (oppFillA && oppFillB) {
        const oppPxA = oppFillA.value.div(nextA);
        const oppPxB = oppFillB.value.div(nextB);
        const oppUnitA = oppPxA.times(effFxA).div(sizes?.a ?? 1);
        const oppUnitB = oppPxB.times(effFxB).div(sizes?.b ?? 1);
        const oppSell = sideA === 'BUY' ? oppUnitA : oppUnitB;
        const oppBuy = sideA === 'SELL' ? oppUnitA : oppUnitB;
        const oppSpread = oppSell.minus(oppBuy).times(10_000).div(oppBuy);
        const oppFee = oppFillA.value.times(effFxA).plus(oppFillB.value.times(effFxB)).times(plan.feeBps).div(10_000);
        const oppGross = oppSell.minus(oppBuy).times(matched);
        oppTrade = {
          gateVwap: oppPxA.toFixed(sizes ? 12 : 8),
          shortVwap: oppPxB.toFixed(sizes ? 12 : 8),
          spreadBps: oppSpread.toFixed(4),
          gross: oppGross.toFixed(4),
          fee: oppFee.toFixed(4),
        };
      }
      result.open = opening ? activeTrade : oppTrade;
      result.close = opening ? oppTrade : activeTrade;
      if (result.open && result.close) {
        const rtFee = new D(result.open.fee).plus(result.close.fee);
        result.roundTripFee = rtFee.toFixed(4);
        result.roundTripPnl = new D(result.open.gross).plus(result.close.gross).minus(rtFee).toFixed(4);
      } else {
        result.roundTripFee = feeTotal.times(2).toFixed(4);
      }
    } else {
      result.roundTripFee = feeTotal.times(2).toFixed(4);
    }
  } else if (fillA && fillB && fxA && fxB) {
    const pxA = makerMode && makerLeg === 'A' && finalMakerPxA.gt(0) ? finalMakerPxA : fillA.value.div(nextA);
    const pxB = makerMode && makerLeg === 'B' && finalMakerPxB.gt(0) ? finalMakerPxB : fillB.value.div(nextB);
    const notA = pxA.times(nextA).times(fxA);
    const notB = pxB.times(nextB).times(fxB);
    const feeTotal = notA.plus(notB).times(plan.feeBps).div(10_000);
    if (koreaPair(pair) && nextA.gt(0)) {
      const refA = nextA.times(qA.mark).times(fxA);
      const refB = nextB.times(qB.mark).times(fxB);
      const impact = refA.minus(notA).plus(notB.minus(refB)).mul(opening ? 1 : -1);
      result.koreaCostBps = impact.plus(feeTotal).mul(10000).div(refA).toFixed();
    }
    const ratioDiffBps = notB.minus(notA.times(pair.ratio)).div(notA.times(pair.ratio)).times(10_000);
    result.worstBps = ratioDiffBps.toFixed(2);
    result.roundTripFee = feeTotal.times(2).toFixed(4);
    const tradeInfo = {
      gateVwap: pxA.toFixed(8),
      shortVwap: pxB.toFixed(8),
      spreadBps: ratioDiffBps.toFixed(2),
      gross: '0',
      fee: feeTotal.toFixed(4),
    };
    if (opening) result.open = tradeInfo;
    else result.close = tradeInfo;
  }

  const levA = account ? (accountLevFor(account, legA.symbol) ?? plan.legALeverage ?? plan.gateLeverage) : (plan.legALeverage ?? plan.gateLeverage);
  const levB = account ? (accountLevFor(account, legB.symbol) ?? plan.legBLeverage ?? plan.shortLeverage) : (plan.legBLeverage ?? plan.shortLeverage);
  const tiersA = (account ? accountRisksFor(account, legA.symbol) : undefined) ?? qA.rule.tiers;
  const tiersB = (account ? accountRisksFor(account, legB.symbol) : undefined) ?? qB.rule.tiers;
  const existingA = riskHeld(account, legA.symbol, ownedA);
  const existingB = riskHeld(account, legB.symbol, ownedB);
  let remainingB: Decimal;
  if (opening) {
    remainingB = (fxA && fxB) || pair.ratioMode === 'qty'
      ? computeLegBTargetQty(pair, remaining, new D(qA.mark), new D(qB.mark), effFxA, effFxB, qB.rule.step)
      : nextB;
  } else if (ownedA.gt(0) && ownedB.gt(0)) {
    remainingB = remaining.gte(ownedA) ? ownedB : down(ownedB.times(remaining).div(ownedA), qB.rule.step);
  } else if ((fxA && fxB) || pair.ratioMode === 'qty') {
    remainingB = computeLegBTargetQty(pair, remaining, new D(qA.mark), new D(qB.mark), effFxA, effFxB, qB.rule.step);
  } else {
    remainingB = nextB;
  }
  const addNotA = opening ? remaining.times(qA.mark).times(effFxA) : new D(0);
  const addNotB = opening ? remainingB.times(qB.mark).times(effFxB) : new D(0);
  const totalNotA = (opening ? existingA.plus(remaining) : D.max(0, existingA.minus(remaining))).times(qA.mark).times(effFxA);
  const totalNotB = (opening ? existingB.plus(remainingB) : D.max(0, existingB.minus(remainingB))).times(qB.mark).times(effFxB);
  const refPxA = fillA?.last ?? refPriceA;
  const refPxB = fillB?.last ?? refPriceB;
  const marketBuySlip = new D(1).plus(new D(plan.slippageBps).div(10_000));
  const limPxA = marketHedgeA
    ? D.max(qA.mark, refPriceA, sideA === 'BUY' ? refPxA.times(marketBuySlip) : refPxA)
    : new D(result.gateLimit ?? qA.mark);
  const limPxB = marketHedgeB
    ? D.max(qB.mark, refPriceB, sideB === 'BUY' ? refPxB.times(marketBuySlip) : refPxB)
    : new D(result.shortLimit ?? qB.mark);
  const worstPxA = marketHedgeA ? limPxA : D.max(qA.mark, limPxA, sideA === 'SELL' ? qA.bid : '0');
  const worstPxB = marketHedgeB ? limPxB : D.max(qB.mark, limPxB, sideB === 'SELL' ? qB.bid : '0');
  const limNotA = opening ? remaining.times(limPxA).times(effFxA) : new D(0);
  const limNotB = opening ? remainingB.times(limPxB).times(effFxB) : new D(0);

  const posMaxA = account && existingA.gt(0) ? accountMaxLevFor(account, legA.symbol) : undefined;
  const posMaxB = account && existingB.gt(0) ? accountMaxLevFor(account, legB.symbol) : undefined;
  if (opening && posMaxA === null) result.errors.push(`${labelA} 持仓杠杆上限无效，请刷新后核对`);
  if (opening && posMaxB === null) result.errors.push(`${labelB} 持仓杠杆上限无效，请刷新后核对`);

  const mA = legMargin(totalNotA, addNotA, limNotA, levA, tiersA, posMaxA);
  const mB = legMargin(totalNotB, addNotB, limNotB, levB, tiersB, posMaxB);
  result.gate = mA;
  result.short = mB;
  if (opening) {
    if (!mA) result.errors.push(`${labelA} 总仓位超出风险档位或杠杆无效`);
    if (!mB) result.errors.push(`${labelB} 总仓位超出风险档位或杠杆无效`);
  }
  if (mA && mB) {
    const orderIM = new D(mA.orderIM ?? '0').plus(mB.orderIM ?? '0');
    const posIM = new D(mA.positionIM).plus(mB.positionIM);
    const posMM = new D(mA.positionMM).plus(mB.positionMM);
    const needA = opening
      ? (marketHedgeA
        ? requiredMarginForGenericMarketLeg({
          side: sideA, markUsd: new D(qA.mark).times(effFxA), bestUsd: refPriceA.times(effFxA), refUsd: refPxA.times(effFxA),
          shares: remaining, held: existingA, leverage: new D(levA), tiers: tiersA, feeBps: plan.feeBps, slippageBps: plan.slippageBps,
        })
        : requiredMarginForGenericLeg({
          side: sideA, markUsd: new D(qA.mark).times(effFxA), limitUsd: limPxA.times(effFxA),
          shares: remaining, held: existingA, leverage: new D(levA), tiers: tiersA, feeBps: plan.feeBps,
        }))
      : new D(0);
    const needB = opening
      ? (marketHedgeB
        ? requiredMarginForGenericMarketLeg({
          side: sideB, markUsd: new D(qB.mark).times(effFxB), bestUsd: refPriceB.times(effFxB), refUsd: refPxB.times(effFxB),
          shares: remainingB, held: existingB, leverage: new D(levB), tiers: tiersB, feeBps: plan.feeBps, slippageBps: plan.slippageBps,
        })
        : requiredMarginForGenericLeg({
          side: sideB, markUsd: new D(qB.mark).times(effFxB), limitUsd: limPxB.times(effFxB),
          shares: remainingB, held: existingB, leverage: new D(levB), tiers: tiersB, feeBps: plan.feeBps,
        }))
      : new D(0);
    const reqMargin = opening && needA && needB ? needA.plus(needB) : new D(0);
    result.orderIM = orderIM.toFixed(4);
    result.positionIM = posIM.toFixed(4);
    result.positionMM = posMM.toFixed(4);
    result.requiredMargin = opening ? (needA && needB ? reqMargin.toFixed(4) : null) : '0';
    if (opening) {
      if (!needA || !needB) {
        result.errors.push('无法核实已有仓位或计划仓位的保证金档位');
      }
      const worstTierA = pickTierForNotional(tiersA, existingA.times(qA.mark).plus(remaining.times(worstPxA)).times(effFxA));
      const worstTierB = pickTierForNotional(tiersB, existingB.times(qB.mark).plus(remainingB.times(worstPxB)).times(effFxB));
      if (!worstTierA || new D(levA).gt(D.min(mA.maxLeverage, worstTierA.maxLeverage))) {
        result.errors.push(`${labelA} 杠杆 ${levA}× 超过当前档位上限 ${worstTierA ? D.min(mA.maxLeverage, worstTierA.maxLeverage).toFixed() : mA.maxLeverage}×，请先调低杠杆`);
      }
      if (!worstTierB || new D(levB).gt(D.min(mB.maxLeverage, worstTierB.maxLeverage))) {
        result.errors.push(`${labelB} 杠杆 ${levB}× 超过当前档位上限 ${worstTierB ? D.min(mB.maxLeverage, worstTierB.maxLeverage).toFixed() : mB.maxLeverage}×，请先调低杠杆`);
      }
      if (qA.capacity !== null && remaining.times(worstPxA).times(effFxA).gt(qA.capacity)) {
        result.errors.push(`${labelA} 可开额度不足（剩余 ${qA.capacity}）`);
      }
      if (qB.capacity !== null && remainingB.times(worstPxB).times(effFxB).gt(qB.capacity)) {
        result.errors.push(`${labelB} 可开额度不足（剩余 ${qB.capacity}）`);
      }
      // 逐仓合约（supportCross === false）不与全仓互抵，独立核验可用保证金及对应计价币种持币状态
      if (account && qA.rule.supportCross === false && quoteCoinA && quoteCoinA !== 'USDT' &&
          account.assetCoins?.length && !account.assetCoins.includes(quoteCoinA)) {
        result.errors.push(`${labelA} 仅支持逐仓模式，账户未检测到对应保证金币种 ${quoteCoinA}`);
      }
      if (account && qB.rule.supportCross === false && quoteCoinB && quoteCoinB !== 'USDT' &&
          account.assetCoins?.length && !account.assetCoins.includes(quoteCoinB)) {
        result.errors.push(`${labelB} 仅支持逐仓模式，账户未检测到对应保证金币种 ${quoteCoinB}`);
      }
      const budget = new D(account ? account.available : plan.capital);
      if (needA && needB && budget.lt(reqMargin)) {
        result.errors.push(`可用保证金不足（含剩余计划、手续费与最坏浮亏）：需约 ${reqMargin.toFixed(2)}，当前 ${budget.toFixed(2)}`);
      }
      if (account?.openBlocked) result.errors.push(account.openBlocked);
    }
  }
  if (koreaPair(pair)) {
    if (Math.abs(qA.markAt - qB.markAt) > 2000) marketIssue(result, '两腿标记价时间差超过 2 秒');
    const maxFirst = plan.korea?.maxNakedUsd;
    if (maxFirst && (!fxA || !fxB || (makerLeg === 'A' ? nextA.mul(worstPxA).mul(fxA)
      : nextB.mul(worstPxB).mul(fxB)).gt(maxFirst))) {
      result.errors.push('首腿本批名义额超过未对冲上限，请降低每批上限');
    }
    if (opening) {
      const target = ownedA.plus(nextA).mul(qA.mark).mul(3);
      const actual = ownedB.plus(nextB).mul(qB.mark);
      if (actual.minus(target).abs().mul(100).gt(target.mul(driftLimitPct))) {
        result.errors.push('本批后名义偏离超过 2%，请调整数量或先对齐持仓');
      }
    } else if (ownedA.gt(remaining) && ownedB.gt(0)) {
      const leaveA = ownedA.minus(remaining);
      const leaveB = ownedB.minus(down(ownedB.mul(remaining).div(ownedA), qB.rule.step));
      if (leaveA.lt(minA) || leaveB.lt(minB)) result.errors.push('平仓后剩余仓位低于起订量，请调整数量或全部退出');
    }
    spreadIssue ??= koreaCondition(market, plan, result, account, ownedMap, now);
  }
  // 预览和执行仅能在价差是唯一阻断项时等待，不能掩盖滑点、额度或保证金错误。
  if (spreadIssue) {
    result.waitForSpread = result.errors.length === 0;
    if (koreaPair(pair)) result.errors.push(spreadIssue);
    else marketIssue(result, spreadIssue);
  }
  return result;
}

/** 盘口暂时缺失或时间差超限时，独立校验通用等量分批开仓的规则、杠杆、风险档位、容量与剩余保证金否决项。 */
export function pairWaitRisk(
  market: Market,
  plan: Plan,
  account: Account | null,
  ownedMap: Readonly<Record<string, string>>,
  done: string,
  partial?: { available?: string; risks: Account['risks']; risksBySymbol?: Account['risksBySymbol']; peerPositionsBySymbol?: Account['peerPositionsBySymbol'] },
): string | undefined {
  const pair = resolvePair(plan);
  const { legA, legB } = pair;
  const { gate: qA, short: qB } = market;
  if (qA.venue !== legA.venue || qB.venue !== legB.venue || !qA.mark || !qB.mark || !qA.rule || !qB.rule ||
      [qA, qB].some(q => q.halted || (q.error && !q.bookUnavailable) || (q.capacityError && !q.capacityUnavailable))) {
    return '行情或合约规则不可用，请核对';
  }
  const makerLeg = resolveMakerLeg(plan);
  const qMaker = makerLeg === 'A' ? qA : qB;
  const qHedge = makerLeg === 'A' ? qB : qA;
  if (plan.mode === 'rpi' && qMaker.rule?.supportRpi !== true) return '挂单腿未确认支持 RPI';
  const marketHedge = usesGenericMarketHedge(plan);
  const marketHedgeA = marketHedge && makerLeg === 'B';
  const marketHedgeB = marketHedge && makerLeg === 'A';
  if (marketHedge && !new D(qHedge.rule!.maxMarket).gt(0)) return '对冲腿不支持市价单或缺少市价上限';
  const quoteCoinA = quoteCoinOf(legA.symbol), quoteCoinB = quoteCoinOf(legB.symbol);
  const fxAStr = fxRateForCoin(quoteCoinA, account?.assetPrices);
  const fxBStr = fxRateForCoin(quoteCoinB, account?.assetPrices);
  if (account ? (!fxAStr || !fxBStr) : ((quoteCoinA && quoteCoinA !== 'USDT') || (quoteCoinB && quoteCoinB !== 'USDT'))) {
    return '缺少计价币折 USD 实时估值，请核对';
  }
  const effFxA = new D(fxAStr ?? '1'), effFxB = new D(fxBStr ?? '1');
  const remaining = new D(plan.qty).minus(done);
  const slice = new D(plan.slice);
  const step = pairStep(pair, qA.rule.step, qB.rule.step);
  if (!remaining.gt(0) || !slice.gt(0) || !remaining.mod(step).isZero() || !slice.mod(step).isZero()) {
    return `每批与剩余主腿数量须为 ${step} 的正整数倍`;
  }
  if (account) {
    if (account.openOrders.length) return '仍有未完成委托';
    if (account.openBlocked) return account.openBlocked;
    const liveLevA = accountLevFor(account, legA.symbol), liveLevB = accountLevFor(account, legB.symbol);
    const planLevA = plan.legALeverage ?? plan.gateLeverage, planLevB = plan.legBLeverage ?? plan.shortLeverage;
    if (!liveLevA || !liveLevB || !new D(liveLevA).eq(planLevA) || !new D(liveLevB).eq(planLevB)) {
      return '实际杠杆已变化，请重新预览';
    }
    if (qA.rule.supportCross === false && quoteCoinA && quoteCoinA !== 'USDT' &&
        account.assetCoins?.length && !account.assetCoins.includes(quoteCoinA)) {
      return `${legA.venue} 仅支持逐仓模式，账户未检测到对应保证金币种 ${quoteCoinA}`;
    }
    if (qB.rule.supportCross === false && quoteCoinB && quoteCoinB !== 'USDT' &&
        account.assetCoins?.length && !account.assetCoins.includes(quoteCoinB)) {
      return `${legB.venue} 仅支持逐仓模式，账户未检测到对应保证金币种 ${quoteCoinB}`;
    }
  }
  const remainingB = computeLegBTargetQty(pair, remaining, new D(qA.mark), new D(qB.mark), effFxA, effFxB, qB.rule.step);
  const sideA = openOrderSide(legA.side), sideB = openOrderSide(legB.side);
  const levA = account ? (accountLevFor(account, legA.symbol) ?? plan.legALeverage ?? plan.gateLeverage) : (plan.legALeverage ?? plan.gateLeverage);
  const levB = account ? (accountLevFor(account, legB.symbol) ?? plan.legBLeverage ?? plan.shortLeverage) : (plan.legBLeverage ?? plan.shortLeverage);
  const partialTierA = partial?.risksBySymbol?.[legA.symbol] ??
    (isLegacyVenue(legA.venue) && legA.symbol === legacyKoruSymbol(legA.venue) ? partial?.risks[legA.venue] : undefined);
  const partialTierB = partial?.risksBySymbol?.[legB.symbol] ??
    (isLegacyVenue(legB.venue) && legB.symbol === legacyKoruSymbol(legB.venue) ? partial?.risks[legB.venue] : undefined);
  const tiersA = (account ? accountRisksFor(account, legA.symbol) : undefined) ?? partialTierA ?? qA.rule.tiers;
  const tiersB = (account ? accountRisksFor(account, legB.symbol) : undefined) ?? partialTierB ?? qB.rule.tiers;
  const existingA = riskHeld(account ?? partial, legA.symbol, new D(ownedMap[legA.symbol] ?? '0').abs());
  const existingB = riskHeld(account ?? partial, legB.symbol, new D(ownedMap[legB.symbol] ?? '0').abs());
  const posMaxA = account && existingA.gt(0) ? accountMaxLevFor(account, legA.symbol) : undefined;
  const posMaxB = account && existingB.gt(0) ? accountMaxLevFor(account, legB.symbol) : undefined;
  if (posMaxA === null || posMaxB === null) return '持仓杠杆上限无效，请刷新后核对';
  const refA = (isMakerMode(plan.mode) && makerLeg === 'A' ? (sideA === 'BUY' ? qA.bid : qA.ask) : (sideA === 'BUY' ? qA.ask : qA.bid)) ?? qA.mark;
  const refB = (isMakerMode(plan.mode) && makerLeg === 'B' ? (sideB === 'BUY' ? qB.bid : qB.ask) : (sideB === 'BUY' ? qB.ask : qB.bid)) ?? qB.mark;
  const marketBuySlip = new D(1).plus(new D(plan.slippageBps).div(10_000));
  const limPxA = marketHedgeA
    ? D.max(qA.mark, refA, sideA === 'BUY' ? new D(refA).times(marketBuySlip) : refA)
    : D.max(refA, qA.mark);
  const lowPxA = D.min(refA, qA.mark);
  const limPxB = marketHedgeB
    ? D.max(qB.mark, refB, sideB === 'BUY' ? new D(refB).times(marketBuySlip) : refB)
    : D.max(refB, qB.mark);
  const lowPxB = D.min(refB, qB.mark);
  const worstPxA = marketHedgeA ? limPxA : D.max(qA.mark, limPxA, sideA === 'SELL' ? (qA.bid ?? '0') : '0');
  const worstPxB = marketHedgeB ? limPxB : D.max(qB.mark, limPxB, sideB === 'SELL' ? (qB.bid ?? '0') : '0');
  const totalNotA = existingA.plus(remaining).times(qA.mark).times(effFxA);
  const totalNotB = existingB.plus(remainingB).times(qB.mark).times(effFxB);
  const mA = legMargin(totalNotA, remaining.times(qA.mark).times(effFxA), remaining.times(limPxA).times(effFxA), levA, tiersA, posMaxA);
  const mB = legMargin(totalNotB, remainingB.times(qB.mark).times(effFxB), remainingB.times(limPxB).times(effFxB), levB, tiersB, posMaxB);
  if (!mA || !mB) return '总仓位超出风险档位或杠杆无效';
  const worstTierA = pickTierForNotional(tiersA, existingA.times(qA.mark).plus(remaining.times(worstPxA)).times(effFxA));
  const worstTierB = pickTierForNotional(tiersB, existingB.times(qB.mark).plus(remainingB.times(worstPxB)).times(effFxB));
  if (!worstTierA || new D(levA).gt(D.min(mA.maxLeverage, worstTierA.maxLeverage)) ||
      !worstTierB || new D(levB).gt(D.min(mB.maxLeverage, worstTierB.maxLeverage))) {
    return '杠杆超过当前档位上限，请先调低杠杆';
  }
  if (qA.capacity !== null && remaining.times(worstPxA).times(effFxA).gt(qA.capacity)) {
    return `${legA.venue} 可开额度不足（剩余 ${qA.capacity}）`;
  }
  if (qB.capacity !== null && remainingB.times(worstPxB).times(effFxB).gt(qB.capacity)) {
    return `${legB.venue} 可开额度不足（剩余 ${qB.capacity}）`;
  }
  const legWaitMargin = (
    side: 'BUY' | 'SELL', markPx: string, refPx: string, highPx: Decimal, lowPx: Decimal,
    fx: Decimal, shares: Decimal, held: Decimal, lev: string, tiers: readonly Tier[], isMarketLeg: boolean,
  ) => {
    const markUsd = new D(markPx).times(fx);
    if (isMarketLeg) {
      const refUsd = new D(refPx).times(fx);
      return requiredMarginForGenericMarketLeg({
        side, markUsd, bestUsd: refUsd, refUsd, shares, held, leverage: new D(lev), tiers,
        feeBps: plan.feeBps, slippageBps: plan.slippageBps,
      });
    }
    const highNeed = requiredMarginForGenericLeg({
      side, markUsd, limitUsd: highPx.times(fx), shares, held, leverage: new D(lev), tiers, feeBps: plan.feeBps,
    });
    if (!highNeed || side !== 'SELL' || lowPx.eq(highPx)) return highNeed;
    const lowNeed = requiredMarginForGenericLeg({
      side, markUsd, limitUsd: lowPx.times(fx), shares, held, leverage: new D(lev), tiers, feeBps: plan.feeBps,
    });
    return lowNeed ? D.max(highNeed, lowNeed) : null;
  };
  const needA = legWaitMargin(sideA, qA.mark, refA, limPxA, lowPxA, effFxA, remaining, existingA, levA, tiersA, marketHedgeA);
  const needB = legWaitMargin(sideB, qB.mark, refB, limPxB, lowPxB, effFxB, remainingB, existingB, levB, tiersB, marketHedgeB);
  if (!needA || !needB) return '无法核实已有仓位或计划仓位的保证金档位';
  const reqMargin = needA.plus(needB);
  const rawBudget = account?.available ?? partial?.available ?? null;
  if (rawBudget === null ? account !== null : new D(rawBudget).lt(reqMargin)) {
    return `可用保证金不足（含剩余计划、手续费与最坏浮亏）：需约 ${reqMargin.toFixed(2)}，当前 ${new D(rawBudget ?? '0').toFixed(2)}`;
  }
  return undefined;
}

export function pricePairBalance(
  q: Quote,
  opts: {
    leg: LegSpec;
    strategy: BalanceStrategy;
    side: 'BUY' | 'SELL';
    reduceOnly: boolean;
    qty: string;
    slippageBps: string;
    feeBps: string;
    tif?: 'FOK' | 'IOC';
  },
  now: number,
  account: Account,
): BalancePricing {
  const opening = !opts.reduceOnly;
  const tif = opts.tif ?? (limitOnlyVenue(opts.leg.venue) ? 'IOC' : 'FOK');
  const errors = quoteErrors(q, now, opening);
  if (q.symbol !== opts.leg.symbol || q.venue !== opts.leg.venue) errors.push('目标合约盘口不匹配');
  if (opts.leg.venue === 'HYPERLIQUID' && !mainHyperliquidQuote(q)) errors.push('Hyperliquid 主盘交易规格不可用');
  if (opts.leg.venue === 'ASTER' && !validAsterQuote(q)) errors.push('Aster 交易规格不可用');
  if (!Number.isSafeInteger(account.at) || account.at > now || now >= account.at + 6000) errors.push('账户现场已过期');
  if (account.openOrders.length) errors.push('当前仍有挂单，请先核对');
  const empty = (): BalancePricing => ({
    errors, qty: null, limitPrice: null, worstPrice: null, estimatedNotional: null, requiredMargin: opening ? null : '0',
  });
  if (!q.rule || !q.mark || !q.bid || !q.ask || errors.length) return empty();
  let rawQty: Decimal;
  try { rawQty = new D(opts.qty); }
  catch { errors.push('残腿数量格式无效'); return empty(); }
  if (!rawQty.isFinite() || !rawQty.gt(0) || !rawQty.mod(q.rule.step).isZero()) {
    errors.push(opening ? '补齐数量不符合合约步长，请改用只减平仓模式' : '残腿数量不符合合约步长');
    return empty();
  }
  const buying = opts.side === 'BUY';
  const slip = new D(opts.slippageBps).div(10_000);
  let slipLimit = buying
    ? down(new D(q.ask).times(slip.plus(1)), q.rule.tick)
    : up(new D(q.bid).times(new D(1).minus(slip)), q.rule.tick);
  slipLimit = inwardPrice(q, slipLimit, buying);
  if (!slipLimit.gt(0)) {
    errors.push('无法按当前滑点生成有效限价');
    return empty();
  }
  const minPrice = buying ? D.min(slipLimit, new D(q.ask)) : slipLimit;
  const minRaw = opening && q.rule.minNotional !== null
    ? D.max(q.rule.min, new D(q.rule.minNotional).div(minPrice))
    : new D(q.rule.min);
  const minOrder = up(minRaw, q.rule.step);
  let qty = rawQty;
  if (rawQty.gt(q.rule.maxLimit)) {
    qty = down(new D(q.rule.maxLimit), q.rule.step);
    const rem = rawQty.minus(qty);
    if (rem.gt(0) && rem.lt(minOrder)) qty = down(rawQty.minus(minOrder), q.rule.step);
  }
  if (qty.lt(minOrder)) {
    errors.push(opening
      ? '补齐数量低于最小委托量 ' + minOrder.toFixed() + '（含最低名义额），请改用只减平仓模式'
      : '残腿数量低于合约最小委托量 ' + minOrder.toFixed());
    return empty();
  }
  const levels = buying ? q.asks : q.bids;
  let worst: Decimal | null = null;
  if (tif === 'IOC') {
    let fillable = new D(0);
    let last: Decimal | null = null;
    for (const [px, sz] of levels) {
      const priceDec = new D(px);
      if (buying ? priceDec.gt(slipLimit) : priceDec.lt(slipLimit)) break;
      fillable = fillable.plus(sz);
      last = priceDec;
    }
    const usableFill = down(fillable, q.rule.step);
    if (!last || !usableFill.gt(0) || usableFill.lt(D.min(qty, minOrder))) {
      errors.push('单腿滑点上限内的深度不足，可适当调高滑点后重试');
      return empty();
    }
    worst = buying ? up(last, q.rule.tick) : down(last, q.rule.tick);
  } else {
    const depth = walkBook(levels, qty);
    if (!depth) {
      errors.push('目标方向盘口深度不足以覆盖平衡数量');
      return empty();
    }
    worst = buying ? up(depth.last, q.rule.tick) : down(depth.last, q.rule.tick);
    if (buying ? worst.gt(slipLimit) : worst.lt(slipLimit)) {
      errors.push('单腿滑点上限内的深度不足，可适当调高滑点后重试');
      return empty();
    }
  }
  const limitIssue = limitOrderIssue(q, qty.toFixed(), slipLimit.toFixed(), opts.reduceOnly, opts.side);
  if (limitIssue) {
    errors.push(limitIssue);
    return empty();
  }
  let requiredMargin: string | null = '0';
  if (opts.reduceOnly) {
    const held = new D(accountPosFor(account, opts.leg.symbol)).abs();
    if (held.lt(qty)) errors.push('实际可平仓位不足');
  } else {
    const coin = quoteCoinOf(opts.leg.symbol);
    const fx = fxRateForCoin(coin, account.assetPrices);
    const missingCoin = coin && coin !== 'USDT' && account.assetCoins?.length && !account.assetCoins.includes(coin);
    if (!fx || (q.rule.supportCross === false && missingCoin)) {
      errors.push('缺少计价币折 USD 汇率或保证金币种，请改用只减平仓模式');
      return empty();
    }
    if (account.openBlocked) errors.push(account.openBlocked);
    const liveLev = accountLevFor(account, opts.leg.symbol);
    if (!liveLev || !new D(liveLev).gt(0)) {
      errors.push('未能读取目标腿实时杠杆');
      return empty();
    }
    const multiple = new D(liveLev);
    const fxDec = new D(fx);
    const markUsd = new D(q.mark).times(fxDec);
    const limitUsd = slipLimit.times(fxDec);
    const held = riskHeld(account, opts.leg.symbol, new D(accountPosFor(account, opts.leg.symbol)).abs());
    const tiers = accountRisksFor(account, opts.leg.symbol) ?? q.rule.tiers;
    const posMax = held.gt(0) ? accountMaxLevFor(account, opts.leg.symbol) : undefined;
    const worstNotionalUsd = qty.times(D.max(q.mark, buying ? q.ask : q.bid, slipLimit)).times(fxDec);
    if (q.capacity !== null && worstNotionalUsd.gt(q.capacity)) errors.push(opts.leg.venue + ' 剩余开仓容量不足');
    const tierBase = pickTierForNotional(tiers, held.plus(qty).times(markUsd));
    const tierWorst = pickTierForNotional(tiers, held.times(markUsd).plus(worstNotionalUsd));
    if (held.lt(0) || !tierBase || !tierWorst || posMax === null
      || (posMax && multiple.gt(posMax))
      || multiple.gt(D.min(tierBase.maxLeverage, tierWorst.maxLeverage))) {
      errors.push(opts.leg.venue + ' 杠杆或委托名义额超出风险档位上限');
    }
    const required = requiredMarginForGenericLeg({
      side: opts.side,
      markUsd,
      limitUsd,
      shares: qty,
      held,
      leverage: multiple,
      tiers,
      feeBps: opts.feeBps,
    });
    if (!required) {
      errors.push('无法核实补齐所需保证金档位');
      requiredMargin = null;
    } else {
      requiredMargin = required.toFixed();
      if (new D(account.available).lt(required)) errors.push('可用保证金不足以补齐缺失腿，请改用只减平仓模式');
    }
  }
  return {
    errors,
    qty: qty.toFixed(),
    limitPrice: slipLimit.toFixed(),
    worstPrice: worst.toFixed(),
    estimatedNotional: qty.times(slipLimit).toFixed(),
    requiredMargin,
  };
}
