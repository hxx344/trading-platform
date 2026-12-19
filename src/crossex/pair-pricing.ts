// 浏览器与执行器共用的通用双腿定价与风险档位纯计算（零 node:* 依赖）。
import Decimal from '../vendor/decimal.mjs';
import type { Market, Quote, Rule, Tier } from './market.ts';
import {
  accountLevFor,
  accountMaxLevFor,
  accountRisksFor,
  baseCoinOf,
  closeOrderSide,
  fxRateForCoin,
  openOrderSide,
  quoteCoinOf,
  resolveMakerLeg,
  resolvePair,
} from './pair.ts';
import type { Margin, Pricing } from './pricing.ts';
import { isMakerMode, type Account, type PairConfig, type Plan } from './types.ts';

export const D = Decimal.clone({ precision: 64 });
const RESERVE_RATE = new D('0.00075');
const down = (v: Decimal, step: string) => v.div(step).floor().times(step);
const up = (v: Decimal, step: string) => v.div(step).ceil().times(step);
const stale = (at: number, now: number, ttl: number) =>
  !Number.isSafeInteger(at) || at <= 0 || at > now + 1000 || now >= at + ttl;

interface Fill { value: Decimal; last: Decimal }
function walkBook(levels: Quote['bids'], qty: Decimal): Fill | null {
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
    if (notional.lte(t.max) || i === tiers.length - 1) {
      return { tier: i + 1, maxLeverage: t.leverage, maintenance: t.maintenance, deduction: t.deduction };
    }
  }
  return null;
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

function legQuoteErrors(q: Quote, label: string, now: number, opening: boolean): string[] {
  const issues: string[] = [];
  if (q.error) issues.push(q.error);
  if (!q.bid || !q.ask || stale(q.at, now, 6000)) issues.push('盘口缺失或过期');
  if (!q.rule || stale(q.ruleAt, now, 30_000)) issues.push('规则缺失或过期');
  if (!q.mark || stale(q.markAt, now, 12_000)) issues.push('标记价缺失或过期');
  if (opening && (q.capacityError || stale(q.capacityAt, now, 6000))) {
    issues.push(q.capacityError ?? '开仓容量过期');
  }
  return issues.map(s => `${label} ${s}`);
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
  if (pair.ratioMode === 'qty') {
    return down(legAQty.times(pair.ratio), stepB);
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
  if (pair.ratioMode === 'qty') {
    return down(legBQty.div(pair.ratio), stepA);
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
    const estB = pair.ratioMode === 'notional'
      ? estA.times(pair.ratio)
      : qA.times(pair.ratio).times(pB).times(fxB);
    const total = Number(estA.plus(estB).toFixed(2));
    return Number.isFinite(total) && total > 0 ? total : null;
  } catch {
    return null;
  }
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
  const qty = down(new D(amountUsd).div(new D(qA.mark).times(fxA)), qA.rule.step);
  return qty.gt(0) && qty.isFinite() ? qty.toFixed() : null;
}

export function computePairPricing(
  market: Market,
  plan: Plan,
  account: Account | null,
  ownedMap: Readonly<Record<string, string>>,
  now: number,
  done = '0',
): Pricing {
  const pair = resolvePair(plan);
  const { legA, legB } = pair;
  const { gate: qA, short: qB } = market;
  const opening = plan.action === 'open';
  const makerMode = isMakerMode(plan.mode);
  const makerLeg = resolveMakerLeg(plan);
  const qMaker = makerLeg === 'A' ? qA : qB;
  const labelA = `${legA.venue} ${baseCoinOf(legA.symbol) ?? legA.symbol}`;
  const labelB = `${legB.venue} ${baseCoinOf(legB.symbol) ?? legB.symbol}`;
  const makerLabel = makerLeg === 'A' ? labelA : labelB;

  const expiresAt = Math.min(
    qA.at + 6000, qA.ruleAt + 30_000, qA.markAt + 12_000, opening ? qA.capacityAt + 6000 : Infinity,
    qB.at + 6000, qB.ruleAt + 30_000, qB.markAt + 12_000, opening ? qB.capacityAt + 6000 : Infinity,
    account ? account.at + 6000 : Infinity,
  );
  const result: Pricing = {
    errors: [], waitForSpread: false, expiresAt,
    next: '0', batches: null, step: qA.rule?.step ?? null,
    gateLimit: null, shortLimit: null, shortEstimate: null, worstBps: null,
    open: null, close: null, gate: null, short: null,
    orderIM: null, positionIM: null, positionMM: null, requiredMargin: null,
    roundTripFee: null, roundTripPnl: null, dividendPnl: '0',
  };

  result.errors.push(...legQuoteErrors(qA, labelA, now, opening), ...legQuoteErrors(qB, labelB, now, opening));
  if (plan.mode === 'rpi' && qMaker.rule && qMaker.rule.supportRpi !== true) {
    result.errors.push(`${makerLabel} 不支持 RPI 挂单，请切换挂单腿或改选普通 Maker / 双 FOK`);
  }
  const fxAStr = fxRateForCoin(quoteCoinOf(legA.symbol), account?.assetPrices);
  const fxBStr = fxRateForCoin(quoteCoinOf(legB.symbol), account?.assetPrices);
  if (pair.ratioMode === 'notional' && (!fxAStr || !fxBStr)) {
    const missing = !fxAStr ? quoteCoinOf(legA.symbol) : quoteCoinOf(legB.symbol);
    if (opening) {
      result.errors.push(`缺少 ${missing ?? '计价币'} 折 USD 实时估值，无法安全折算异标的开仓比例（请先连接账户或刷新）`);
    }
  }
  const fxA = fxAStr ? new D(fxAStr) : null;
  const fxB = fxBStr ? new D(fxBStr) : null;

  if (!qA.rule || !qB.rule || !qA.mark || !qB.mark || !qA.bid || !qA.ask || !qB.bid || !qB.ask) {
    return result;
  }

  const remaining = new D(plan.qty).minus(done);
  const slice = new D(plan.slice);
  if (!remaining.gt(0) || !slice.gt(0) || !remaining.mod(qA.rule.step).isZero() || !slice.mod(qA.rule.step).isZero()) {
    result.errors.push(`每批与剩余主腿数量须为 ${qA.rule.step} 的正整数倍`);
    return result;
  }

  const sideA = opening ? openOrderSide(legA.side) : closeOrderSide(legA.side);
  const sideB = opening ? openOrderSide(legB.side) : closeOrderSide(legB.side);
  const refPriceA = new D(sideA === 'BUY' ? qA.ask : qA.bid);
  const refPriceB = new D(sideB === 'BUY' ? qB.ask : qB.bid);
  const makerPxA = sideA === 'BUY'
    ? D.min(up(new D(qA.bid), qA.rule.tick), down(new D(qA.ask).minus(qA.rule.tick), qA.rule.tick))
    : D.max(down(new D(qA.ask), qA.rule.tick), up(new D(qA.bid).plus(qA.rule.tick), qA.rule.tick));
  const makerPxB = sideB === 'BUY'
    ? D.min(up(new D(qB.bid), qB.rule.tick), down(new D(qB.ask).minus(qB.rule.tick), qB.rule.tick))
    : D.max(down(new D(qB.ask), qB.rule.tick), up(new D(qB.bid).plus(qB.rule.tick), qB.rule.tick));
  const effMinPriceA = opening && makerMode && makerLeg === 'A' && makerPxA.gt(0) ? D.min(refPriceA, makerPxA) : refPriceA;
  const effMinPriceB = opening && makerMode && makerLeg === 'B' && makerPxB.gt(0) ? D.min(refPriceB, makerPxB) : refPriceB;
  const minA = up(minQty(qA.rule, effMinPriceA, opening), qA.rule.step);
  const count = remaining.div(slice).ceil();
  if (count.times(minA).gt(remaining) || count.gt(Number.MAX_SAFE_INTEGER)) {
    result.errors.push(`无法按每批上限拆分，主腿每批至少 ${minA.toFixed()} 股（含最低名义额）`);
    return result;
  }
  const nextA = D.min(slice, remaining.minus(count.minus(1).times(minA)));
  result.batches = count.toNumber();
  result.next = nextA.toFixed();
  if (nextA.gt(qA.rule.maxLimit)) {
    result.errors.push(`主腿单笔超过限价上限 ${qA.rule.maxLimit}`);
  }

  let nextB: Decimal;
  if (opening) {
    if (!fxA || !fxB) {
      result.errors.push('缺少计价币汇率，无法计算对冲腿数量');
      return result;
    }
    nextB = computeLegBTargetQty(pair, nextA, new D(qA.mark), new D(qB.mark), fxA, fxB, qB.rule.step);
  } else {
    const ownedA = new D(ownedMap[legA.symbol] ?? '0').abs();
    const ownedB = new D(ownedMap[legB.symbol] ?? '0').abs();
    if (ownedA.gt(0) && ownedB.gt(0)) {
      const share = nextA.gte(ownedA) ? new D(1) : nextA.div(ownedA);
      nextB = share.eq(1) ? ownedB : down(ownedB.times(share), qB.rule.step);
    } else if (fxA && fxB) {
      nextB = computeLegBTargetQty(pair, nextA, new D(qA.mark), new D(qB.mark), fxA, fxB, qB.rule.step);
    } else {
      nextB = new D(0);
    }
  }
  result.nextB = nextB.toFixed();
  const minB = minQty(qB.rule, effMinPriceB, opening);
  if (nextB.lt(minB)) {
    result.errors.push(`${labelB} 计算量 ${nextB.toFixed()} 低于最小下单量 ${minB.toFixed()}，请适当增大本批金额`);
  }
  if (nextB.gt(qB.rule.maxLimit)) {
    result.errors.push(`${labelB} 单笔超过限价上限 ${qB.rule.maxLimit}，请调低每批数量`);
  }

  const levelsA = sideA === 'BUY' ? qA.asks : qA.bids;
  const levelsB = sideB === 'BUY' ? qB.asks : qB.bids;
  const fillA = walkBook(levelsA, nextA);
  const fillB = nextB.gt(0) ? walkBook(levelsB, nextB) : null;
  if (!fillA) result.errors.push(`${labelA} 盘口深度不足以覆盖 ${nextA.toFixed()} 股`);
  if (!fillB && nextB.gt(0)) result.errors.push(`${labelB} 盘口深度不足以覆盖 ${nextB.toFixed()} 股`);

  const slip = new D(plan.slippageBps).div(10_000);
  const limitA = sideA === 'BUY'
    ? down(new D(qA.ask).times(new D(1).plus(slip)), qA.rule.tick)
    : up(new D(qA.bid).times(new D(1).minus(slip)), qA.rule.tick);
  const limitB = sideB === 'BUY'
    ? down(new D(qB.ask).times(new D(1).plus(slip)), qB.rule.tick)
    : up(new D(qB.bid).times(new D(1).minus(slip)), qB.rule.tick);

  if (makerMode && makerLeg === 'A') {
    if (makerPxA.gt(0)) result.gateLimit = makerPxA.toFixed();
    else result.errors.push(`${labelA} 无法计算安全 Maker 挂单价`);
    result.shortLimit = limitB.toFixed();
    result.shortEstimate = fillB?.last.toFixed() ?? null;
  } else if (makerMode && makerLeg === 'B') {
    result.gateLimit = limitA.toFixed();
    if (makerPxB.gt(0)) result.shortLimit = makerPxB.toFixed();
    else result.errors.push(`${labelB} 无法计算安全 Maker 挂单价`);
    result.shortEstimate = fillA?.last.toFixed() ?? null;
  } else {
    result.gateLimit = limitA.toFixed();
    result.shortLimit = limitB.toFixed();
    result.shortEstimate = fillB?.last.toFixed() ?? null;
  }

  if ((!makerMode || makerLeg === 'B') && fillA) {
    const reqA = sideA === 'BUY' ? up(fillA.last, qA.rule.tick) : down(fillA.last, qA.rule.tick);
    if (sideA === 'BUY' ? reqA.gt(limitA) : reqA.lt(limitA)) {
      result.errors.push(`${labelA} 吃单滑点超出 ${plan.slippageBps} bp 上限`);
    }
  }
  if ((!makerMode || makerLeg === 'A') && fillB) {
    const reqB = sideB === 'BUY' ? up(fillB.last, qB.rule.tick) : down(fillB.last, qB.rule.tick);
    if (sideB === 'BUY' ? reqB.gt(limitB) : reqB.lt(limitB)) {
      result.errors.push(`${labelB} 吃单滑点超出 ${plan.slippageBps} bp 上限`);
    }
  }

  if (pair.ratioMode === 'qty' && fillA && fillB) {
    const sellVal = sideA === 'SELL' ? fillA.value : fillB.value;
    const buyVal = sideA === 'BUY' ? fillA.value : fillB.value;
    const spread = sellVal.minus(buyVal).times(10_000).div(buyVal);
    result.worstBps = spread.toFixed(4);
    if (spread.lt(plan.spreadBps)) {
      result.waitForSpread = true;
      result.errors.push(`当前价差 ${spread.toFixed(2)} bp 低于目标 ${plan.spreadBps} bp`);
    }
  } else if (fillA && fillB && fxA && fxB) {
    const notA = fillA.value.times(fxA);
    const notB = fillB.value.times(fxB);
    const feeTotal = notA.plus(notB).times(plan.feeBps).div(10_000);
    const ratioDiffBps = notB.minus(notA.times(pair.ratio)).div(notA.times(pair.ratio)).times(10_000);
    result.worstBps = ratioDiffBps.toFixed(2);
    result.roundTripFee = feeTotal.times(2).toFixed(4);
    const tradeInfo = {
      gateVwap: fillA.value.div(nextA).toFixed(8),
      shortVwap: fillB.value.div(nextB).toFixed(8),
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
  const effFxA = fxA ?? new D(1);
  const effFxB = fxB ?? new D(1);
  const existingA = new D(ownedMap[legA.symbol] ?? '0').abs();
  const existingB = new D(ownedMap[legB.symbol] ?? '0').abs();
  const addNotA = opening ? nextA.times(qA.mark).times(effFxA) : new D(0);
  const addNotB = opening ? nextB.times(qB.mark).times(effFxB) : new D(0);
  const totalNotA = (opening ? existingA.plus(nextA) : D.max(0, existingA.minus(nextA))).times(qA.mark).times(effFxA);
  const totalNotB = (opening ? existingB.plus(nextB) : D.max(0, existingB.minus(nextB))).times(qB.mark).times(effFxB);
  const limNotA = opening ? nextA.times(result.gateLimit ?? qA.mark).times(effFxA) : new D(0);
  const limNotB = opening ? nextB.times(result.shortLimit ?? qB.mark).times(effFxB) : new D(0);

  const mA = legMargin(totalNotA, addNotA, limNotA, levA, tiersA, account ? accountMaxLevFor(account, legA.symbol) : undefined);
  const mB = legMargin(totalNotB, addNotB, limNotB, levB, tiersB, account ? accountMaxLevFor(account, legB.symbol) : undefined);
  result.gate = mA;
  result.short = mB;
  if (mA && mB) {
    const orderIM = new D(mA.orderIM ?? '0').plus(mB.orderIM ?? '0');
    const posIM = new D(mA.positionIM).plus(mB.positionIM);
    const posMM = new D(mA.positionMM).plus(mB.positionMM);
    const reqMargin = opening ? orderIM.times(new D('1.02')) : new D(0);
    result.orderIM = orderIM.toFixed(4);
    result.positionIM = posIM.toFixed(4);
    result.positionMM = posMM.toFixed(4);
    result.requiredMargin = reqMargin.toFixed(4);
    if (opening) {
      if (new D(levA).gt(mA.maxLeverage)) result.errors.push(`${labelA} 杠杆 ${levA}× 超过当前档位上限 ${mA.maxLeverage}×，请先调低杠杆`);
      if (new D(levB).gt(mB.maxLeverage)) result.errors.push(`${labelB} 杠杆 ${levB}× 超过当前档位上限 ${mB.maxLeverage}×，请先调低杠杆`);
      if (qA.capacity !== null && addNotA.gt(qA.capacity)) result.errors.push(`${labelA} 可开额度不足（剩余 ${qA.capacity}）`);
      if (qB.capacity !== null && addNotB.gt(qB.capacity)) result.errors.push(`${labelB} 可开额度不足（剩余 ${qB.capacity}）`);
      if (account && new D(account.available).lt(reqMargin)) {
        result.errors.push(`可用保证金不足：需约 ${reqMargin.toFixed(2)}，当前 ${new D(account.available).toFixed(2)}`);
      }
      if (account?.openBlocked) result.errors.push(account.openBlocked);
    }
  }
  return result;
}
