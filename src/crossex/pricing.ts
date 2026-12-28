// 仅做十进制计算，页面和执行进程共用。委托保护与数量判断都不依赖格式化后的展示值。
import Decimal from '../vendor/decimal.mjs';
import type { Book, Market, Quote, Rule, Tier } from './market.ts';
import { isLegacyVenue, legacyKoruSymbol } from './pair.ts';
import { isFokMode, isMakerMode, usesMarketHedge, usesQueuePricing, type Account, type BalanceStrategy, type LegacyVenue, type Plan, type Venue } from './types.ts';

export interface Trade {
  gateVwap: string; shortVwap: string; spreadBps: string; gross: string; fee: string;
}
export interface Margin {
  notional: string; tier: number; maxLeverage: string; leverage: string;
  orderIM: string | null; positionIM: string; positionMM: string;
}
export interface Pricing {
  errors: string[]; waitForSpread: boolean; expiresAt: number;
  koreaCostBps?: string;
  next: string; nextB?: string; batches: number | null; step: string | null;
  gateLimit: string | null; shortLimit: string | null; shortEstimate: string | null; worstBps: string | null;
  open: Trade | null; close: Trade | null;
  gate: Margin | null; short: Margin | null;
  orderIM: string | null; positionIM: string | null; positionMM: string | null;
  requiredMargin: string | null;
  roundTripFee: string | null; roundTripPnl: string | null; dividendPnl: string | null;
}
export interface PricingBase {
  pricing: Pricing;
  belowSpread: boolean;
  opening: boolean;
  staticErrors: string[];
}

const D = Decimal.clone({ precision: 120 });
// 可平量、配比与任务进度只用本组。保证金和档位按该合约在全户的总敞口计算。
export function riskHeld(account: Pick<Account, 'peerPositionsBySymbol'> | null | undefined, symbol: string, held: Decimal): Decimal {
  const peer = account?.peerPositionsBySymbol?.[symbol];
  return peer && held.gte(0) ? held.plus(new D(peer).abs()) : held;
}
const reserve = new D('0.00075');
const down = (value: Decimal, step: string) => value.div(step).floor().times(step);
const up = (value: Decimal, step: string) => value.div(step).ceil().times(step);
const bps = (sell: Decimal, buy: Decimal) => sell.minus(buy).times(10000).div(buy).toFixed(8);

function jointStep(a: Rule, b: Rule): string {
  // 对齐小数位后取最小公倍数，不能只取两者中较大的步长。
  const left = new D(a.step), right = new D(b.step);
  let x = left, y = right;
  while (y.gt(0)) [x, y] = [y, x.mod(y)];
  return left.times(right).div(x).toFixed();
}

export function qtyForAmount({ gate, short }: Market, amount: string): string | null {
  if (!gate.rule || !short.rule || !gate.mark || !short.mark || !/^\d{1,18}(?:\.\d{1,24})?$/.test(amount)) return null;
  const qty = down(new D(amount).div(D.max(gate.mark, short.mark)), jointStep(gate.rule, short.rule));
  return qty.gt(0) && qty.isFinite() ? qty.toFixed() : null;
}

function stale(at: number, now: number, ttl: number) {
  return !Number.isSafeInteger(at) || at <= 0 || at > now + 1000 || now >= at + ttl;
}
function quoteStaticErrors(q: Quote, opening: boolean): string[] {
  const issues: string[] = [];
  if (q.error) issues.push(q.error);
  if (!q.bid || !q.ask) issues.push('盘口缺失或过期');
  if (!q.rule) issues.push('规则缺失或过期');
  if (!q.mark) issues.push('标记价缺失或过期');
  if (opening && q.capacityError) issues.push(q.capacityError);
  return issues.map(s => q.venue + ' ' + s);
}
// Count at the source. A second, non-market error always vetoes the wait.
const temporary = new WeakMap<Pricing, number>();
export function marketIssue(result: Pricing, message: string) {
  temporary.set(result, (temporary.get(result) ?? 0) + 1);
  result.errors.push(message);
}
export function onlyMarketIssues(result: Pricing) {
  return result.errors.length > 0 && temporary.get(result) === result.errors.length;
}
export function quoteErrors(q: Quote, now: number, opening: boolean, result?: Pricing, label: string = q.venue): string[] {
  const issues: string[] = [];
  const expired = (at: number) => Number.isSafeInteger(at) && at > 0 && at <= now;
  const add = (msg: string, retry?: boolean) => {
    const message = label + ' ' + msg;
    if (!result) issues.push(message);
    else if (retry && !q.halted) marketIssue(result, message);
    else result.errors.push(message);
  };
  if (q.error) add(q.error, q.bookUnavailable);
  if (!q.bid || !q.ask || stale(q.at, now, 6000)) add('盘口缺失或过期', q.bookUnavailable || (!!q.bid && !!q.ask && expired(q.at)));
  if (!q.rule || stale(q.ruleAt, now, 30_000)) add('规则缺失或过期', !!q.rule && expired(q.ruleAt));
  if (!q.mark || stale(q.markAt, now, 12_000)) add('标记价缺失或过期', !!q.mark && expired(q.markAt));
  if (opening && (q.capacityError || stale(q.capacityAt, now, 6000))) {
    add(q.capacityError ?? '开仓容量过期', q.capacityUnavailable || (!q.capacityError && expired(q.capacityAt)));
  }
  return issues;
}
function expires(q: Quote, opening: boolean): number {
  return Math.min(q.at + 6000, q.ruleAt + 30_000, q.markAt + 12_000, opening ? q.capacityAt + 6000 : Infinity);
}

export function freshHedgeQuote(q: Quote, plan: Plan, now: number) {
  return q.venue === plan.short && !quoteErrors(q, now, plan.action === 'open').length;
}

export function makerMarketExpired(market: Market, plan: Plan, now: number) {
  return [market.gate, market.short].some(q => now >= expires(q, plan.action === 'open'));
}

interface Fill { value: Decimal; last: Decimal }
function fill(levels: Quote['bids'], qty: Decimal): Fill | null {
  let left = qty, value = new D(0);
  for (const [price, shares] of levels) {
    const take = D.min(left, shares);
    value = value.plus(take.times(price));
    left = left.minus(take);
    if (left.isZero()) return { value, last: new D(price) };
  }
  return null;
}
function trade(gate: Fill | null, short: Fill | null, opening: boolean, qty: Decimal, feeBps: string, hedgeQty = qty): Trade | null {
  if (!gate || !short) return null;
  const [sell, buy] = opening ? [short.value, gate.value] : [gate.value, short.value];
  return {
    gateVwap: gate.value.div(qty).toFixed(12), shortVwap: short.value.div(hedgeQty).toFixed(12),
    spreadBps: bps(sell, buy), gross: sell.minus(buy).toFixed(),
    fee: sell.plus(buy).times(feeBps).div(10000).toFixed(),
  };
}

// 只读对照沿用整批逐档取价与费用公式。只接受已确定的本批量，不推算批次或限价。
export function compareDepth(
  gate: Book | null,
  rpi: Book | null,
  hedge: Book | null,
  next: string,
  feeBps: string,
  hedgeNext = next,
  rpiNext = next,
  sizes?: { a: number; b: number } | null,
) {
  const qty = new D(next), hedgeQty = new D(hedgeNext), rpiQty = new D(rpiNext);
  function depth(book: Book | null, size: Decimal) {
    if (!book) return null;
    const buy = size.gt(0) ? fill(book.asks, size) : null;
    const sell = size.gt(0) ? fill(book.bids, size) : null;
    const ask = new D(book.asks[0][0]), bid = new D(book.bids[0][0]);
    return {
      buy, sell, buyVwap: buy?.value.div(size).toFixed(12), sellVwap: sell?.value.div(size).toFixed(12),
      width: ask.minus(bid).times(20000).div(ask.plus(bid)).toFixed(8),
    };
  }
  const ordinary = depth(gate, qty), reference = depth(rpi, rpiQty), short = depth(hedge, hedgeQty);
  function pair(book: Book | null, long: ReturnType<typeof depth>, longQty: Decimal) {
    const skew = !!book && !!hedge && Math.abs(book.at - hedge.at) > 2000;
    const matched = sizes ? hedgeQty.mul(sizes.b).eq(qty.mul(sizes.a)) : hedgeQty.eq(qty);
    if (!long || !short || skew || !longQty.eq(qty) || !matched) return { skew, open: null, close: null };
    return {
      skew, open: trade(long.buy, short.sell, true, qty, feeBps, hedgeQty),
      close: trade(long.sell, short.buy, false, qty, feeBps, hedgeQty),
    };
  }
  const regular = pair(gate, ordinary, qty);
  const { open, close } = regular;
  const fee = open && close ? new D(open.fee).plus(close.fee) : null;
  return {
    ordinary, reference, short, regular, inclusive: pair(rpi, reference, rpiQty),
    fee: fee?.toFixed(), pnl: fee && open && close ? new D(open.gross).plus(close.gross).minus(fee).toFixed() : null,
  };
}

function minimum(rule: Rule, minPrice: Decimal, opening: boolean): Decimal {
  return opening && rule.minNotional !== null
    ? D.max(rule.min, new D(rule.minNotional).div(minPrice)) : new D(rule.min);
}
function batchSize(result: Pricing, plan: Plan, remaining: Decimal, gate: Rule, short: Rule,
  minGatePrice: Decimal, minShortPrice: Decimal): Decimal | null {
  const step = jointStep(gate, short);
  result.step = step;
  const slice = new D(plan.slice);
  if (!remaining.gt(0) || !slice.gt(0) || !remaining.mod(step).isZero() || !slice.mod(step).isZero()) {
    result.errors.push('每批与剩余股数须为共同步长 ' + step + ' 的正整数倍');
    return null;
  }
  const opening = plan.action === 'open';
  const min = up(D.max(minimum(gate, minGatePrice, opening), minimum(short, minShortPrice, opening)), step);
  const count = remaining.div(slice).ceil();
  if (count.times(min).gt(remaining) || count.gt(Number.MAX_SAFE_INTEGER)) {
    result.errors.push('无法按每批上限拆分，每批至少 ' + min.toFixed() + ' 股（含最低名义额）');
    return null;
  }
  result.batches = count.toNumber();
  // 例如 9 股、每笔 3–4 股时须 3+3+3，不能 4+4+1。
  const next = D.min(slice, remaining.minus(count.minus(1).times(min)));
  if (usesMarketHedge(plan)) {
    if (next.gt(gate.maxLimit)) result.errors.push('单笔超过限价单上限，请调低每批股数');
    if (next.gt(short.maxMarket)) result.errors.push('单笔超过市价单上限，请调低每批股数');
  } else if (next.gt(D.min(gate.maxLimit, short.maxLimit))) {
    result.errors.push('单笔超过限价单上限，请调低每批股数');
  }
  result.next = next.toFixed();
  return next;
}

// FOK 两腿必须各自覆盖整批。用最后一档而非均价验证最坏成交，再把价差余量分给两腿。
export function fokLimits(result: Pricing, plan: Pick<Plan, 'action' | 'spreadBps'>,
  buy: Pick<Fill, 'last'>, sell: Pick<Fill, 'last'>, buyTick: string, sellTick: string,
  maxBuy: Decimal, minSell: Decimal): boolean {
  const requiredBuy = up(buy.last, buyTick), requiredSell = down(sell.last, sellTick);
  if (requiredBuy.gt(maxBuy) || requiredSell.lt(minSell)) {
    marketIssue(result, '单腿滑点上限内的深度不足');
    return false;
  }
  const ratio = new D(1).plus(new D(plan.spreadBps).div(10000));
  const slack = requiredSell.minus(requiredBuy.times(ratio));
  let buyer = maxBuy, seller = minSell;
  if (slack.lt(0)) {
    buyer = requiredBuy;
    seller = requiredSell;
  } else if (seller.lt(buyer.times(ratio))) {
    if (plan.action === 'open') {
      // 开仓第二腿（空腿）为卖方，分配 75% 价差余量降低 FOK 拒单率。
      seller = D.max(minSell, up(requiredSell.minus(slack.times('0.75')), sellTick));
      buyer = ratio.gt(0) ? D.min(maxBuy, down(seller.div(ratio), buyTick)) : maxBuy;
    } else {
      // 平仓第二腿（空腿）为买方，分配 75% 价差余量降低 FOK 拒单率。
      buyer = ratio.gt(0) ? D.min(maxBuy, down(requiredBuy.plus(slack.div(ratio).times('0.75')), buyTick)) : maxBuy;
      seller = D.max(minSell, up(buyer.times(ratio), sellTick));
    }
  }
  const [longLimit, shortLimit] = plan.action === 'open' ? [buyer, seller] : [seller, buyer];
  result.gateLimit = longLimit.toFixed();
  result.shortLimit = shortLimit.toFixed();
  result.worstBps = bps(seller, buyer);
  return seller.lt(buyer.times(ratio));
}

// 按可对冲的最差档倒推硬边界。挂单排位只影响报价，不能触发保护撤单或放宽此边界。
const spreadRatio = (plan: Plan) => new D(1).plus(new D(plan.spreadBps).div(10000));
function makerGateBound(gate: Quote, plan: Plan, hedge: Decimal): Decimal {
  const tick = gate.rule!.tick, ratio = spreadRatio(plan);
  if (plan.action === 'open') {
    const passive = up(new D(gate.ask!), tick).minus(tick);
    return ratio.isZero() ? passive : D.min(passive, down(hedge.div(ratio), tick));
  }
  return D.max(down(new D(gate.bid!), tick).plus(tick), up(hedge.times(ratio), tick));
}

export type MakerPace = { catchUp: boolean; previousPrice?: string };

function makerTarget(gate: Quote, plan: Plan, bound: Decimal, pace?: MakerPace, resting?: Decimal): Decimal {
  if (!usesQueuePricing(plan) || pace?.catchUp) return bound;
  const tick = gate.rule!.tick;
  if (plan.action === 'close') {
    const ask = new D(gate.ask!);
    if (resting && (resting.lte(ask) || (pace?.previousPrice && ask.eq(pace.previousPrice)))) return resting;
    const quoted = up(ask, tick);
    return D.max(bound, pace?.previousPrice && ask.eq(pace.previousPrice) ? quoted : quoted.minus(tick));
  }
  const bid = new D(gate.bid!);
  // 买一可能包含活单或刚撤的上一单。并列时保留时间优先，只有严格更高的买价才算被抢。
  if (resting && (resting.gte(bid) || (pace?.previousPrice && bid.eq(pace.previousPrice)))) return resting;
  if (pace?.previousPrice && bid.eq(pace.previousPrice)) return D.min(bound, down(bid, tick));
  return D.min(bound, down(bid, tick).plus(tick));
}

function minMakerPrice(gate: Quote, plan: Plan, minSell: Decimal, pace?: MakerPace) {
  return D.max(gate.rule!.tick, makerTarget(gate, plan, makerGateBound(gate, plan, minSell), pace));
}

// 挂单期间不得放宽预先配好的对冲界限。按当前一档和规则重新收紧，随后用 checkHedge 复核可吃深度和账户。
export function makerHedgeLimit(q: Quote, plan: Plan, gatePrice: string, originalLimit: string): string {
  if (q.venue !== plan.short || !q.rule || !q.bid || !q.ask) throw new Error('对冲盘口或规则缺失');
  const gate = new D(gatePrice), ratio = spreadRatio(plan), slip = new D(plan.slippageBps).div(10000);
  if (plan.action === 'open') {
    const floor = D.max(originalLimit, new D(q.bid).times(new D(1).minus(slip)), gate.times(ratio));
    return up(floor, q.rule.tick).toFixed();
  }
  const ceiling = D.min(originalLimit, new D(q.ask).times(slip.plus(1)));
  return down(ratio.isZero() ? ceiling : D.min(ceiling, gate.div(ratio)), q.rule.tick).toFixed();
}

export function hedgeSize(q: Quote, plan: Plan, unhedged: string, limit: string): string {
  if (!q.rule || q.venue !== plan.short || !new D(limit).gt(0)) throw new Error('对冲数量规则或限价无效');
  const qty = down(D.min(unhedged, q.rule.maxLimit), q.rule.step);
  return qty.gte(minimum(q.rule, new D(limit), plan.action === 'open')) ? qty.toFixed() : '0';
}

export function marketHedgeSize(q: Quote, plan: Plan, unhedged: string): string {
  const opening = plan.action === 'open';
  if (!usesMarketHedge(plan) || q.venue !== plan.short || !q.rule || !q.bid || !q.ask || (opening && !q.mark)) {
    throw new Error('对冲盘口或规则缺失');
  }
  const left = new D(unhedged);
  if (!left.isFinite() || !left.gt(0)) return '0';
  const hedgeable = down(left, q.rule.step);
  if (!hedgeable.gt(0)) return '0';
  const maxSingle = D.min(hedgeable, down(new D(q.rule.maxMarket), q.rule.step));
  if (!maxSingle.gt(0)) return '0';
  const depth = fill(opening ? q.bids : q.asks, maxSingle);
  const minPrice = opening ? D.min(q.mark!, q.bid, depth?.last ?? q.bid) : new D(q.ask);
  if (!minPrice.gt(0)) return '0';
  const minOrder = up(minimum(q.rule, minPrice, opening), q.rule.step);
  if (maxSingle.lt(minOrder)) return '0';
  let qty = maxSingle;
  if (hedgeable.gt(maxSingle)) {
    const rem = hedgeable.minus(maxSingle);
    if (rem.gt(0) && rem.lt(minOrder)) {
      const shrunk = down(hedgeable.minus(minOrder), q.rule.step);
      if (shrunk.gte(minOrder)) qty = shrunk;
    }
  }
  return qty.toFixed();
}

/** 深度或单笔上限不足时也会得到零对冲量，只有数量本身不够最小委托量才算零头。 */
export function belowHedgeMinimum(q: Quote, plan: Plan, unhedged: string, slippageBps = '0'): boolean {
  if (!q.rule || !q.bid || !q.ask) return false;
  const opening = plan.action === 'open';
  const price = opening ? D.min(q.mark ?? q.bid, q.bid).times(new D(1).minus(new D(slippageBps).div(10000))) : new D(q.ask);
  return price.gt(0) && new D(unhedged).lt(up(minimum(q.rule, price, opening), q.rule.step));
}

function makerLimits(result: Pricing, market: Market, plan: Plan, depth: Fill | null, slipLimit: Decimal, pace?: MakerPace) {
  if (!depth) {
    marketIssue(result, '对冲盘口深度不足以覆盖整批');
    return;
  }
  const { gate, short } = market, opening = plan.action === 'open';
  const last = (opening ? down : up)(depth.last, short.rule!.tick);
  if (opening ? last.lt(slipLimit) : last.gt(slipLimit)) {
    marketIssue(result, '对冲腿滑点上限内的深度不足');
    return;
  }
  const maker = makerTarget(gate, plan, makerGateBound(gate, plan, last), pace);
  if (!maker.gt(0)) {
    result.errors.push('无法按最小价位生成有效的 Gate 挂单价');
    return;
  }
  if (usesMarketHedge(plan)) {
    result.gateLimit = maker.toFixed();
    result.shortLimit = null;
    result.shortEstimate = last.toFixed();
    result.worstBps = opening ? bps(last, maker) : bps(maker, last);
    return;
  }
  const hedge = new D(makerHedgeLimit(short, plan, maker.toFixed(), slipLimit.toFixed()));
  if (opening ? last.lt(hedge) : last.gt(hedge)) {
    marketIssue(result, '对冲腿保护价内的深度不足');
    return;
  }
  result.gateLimit = maker.toFixed();
  result.shortLimit = hedge.toFixed();
  result.shortEstimate = last.toFixed();
  result.worstBps = opening ? bps(hedge, maker) : bps(maker, hedge);
}

function tierAt(tiers: Tier[], notional: Decimal): number {
  return tiers.findIndex(t => notional.gte(t.min) && notional.lte(t.max));
}
const orderIM = (value: Decimal, leverage: Decimal) => value.div(leverage).plus(value.times(reserve).times(2));
export const positionIM = (value: Decimal, leverage: Decimal) => value.div(leverage).plus(value.times(reserve));
const positionMM = (value: Decimal, tier: Tier) =>
  value.times(tier.maintenance).minus(tier.deduction).plus(value.times(reserve));

export function leverageCheck(market: Market | Quote, account: Account, venue: Venue, target: string, now: number): {
  error: string | null; maxLeverage: string | null; additionalIM: string | null;
} {
  const deny = (error: string, maxLeverage: string | null = null) => ({ error, maxLeverage, additionalIM: null });
  if (!isLegacyVenue(venue)) return deny('请使用通用杠杆校验');
  const quote = 'short' in market ? (venue === 'GATE' ? market.gate : market.short) : market;
  if (quote.venue !== venue) return deny('请先切换到目标合约对应的空腿行情');
  if (account.at > now || stale(account.at, now, 6000)) return deny('账户现场已过期，请重新核对');
  if (!quote.rule || stale(quote.ruleAt, now, 30_000)) return deny('合约规则或风险档位缺失或过期');
  const shares = riskHeld(account, legacyKoruSymbol(venue), new D(account.positions[venue]).abs());
  let value = new D(0);
  if (!shares.isZero()) {
    if (account.openBlocked) return deny('账户保证金率不足，暂不能带仓调整杠杆');
    if (!quote.mark || !new D(quote.mark).gt(0) || stale(quote.markAt, now, 12_000)) return deny('标记价缺失或过期');
    value = shares.times(quote.mark);
  }
  const tiers = account.risks[venue] ?? quote.rule.tiers;
  const tierMax = tiers[tierAt(tiers, value)]?.leverage;
  if (!tierMax) return deny('实际持仓超出风险档位');
  const positionMax = shares.isZero() ? undefined : account.positionMaxLeverage?.[venue];
  if (positionMax === null) return deny('持仓杠杆上限无效，请刷新后核对');
  const maxLeverage = D.min(tierMax, positionMax ?? tierMax).toFixed();
  if (!/^[1-9]\d{0,2}$/.test(target)) return deny('目标杠杆须为 1 至 999 的整数', maxLeverage);
  if (!/^[1-9]\d{0,2}$/.test(account.leverage[venue])) return deny('当前杠杆无效，请重新核对', maxLeverage);
  const current = new D(account.leverage[venue]), next = new D(target);
  if (next.gt(maxLeverage)) return deny('目标杠杆超过当前风险档位上限', maxLeverage);
  if (value.isZero() || next.gte(current)) return { error: null, maxLeverage, additionalIM: '0' };
  // 同一标记价下两次持仓 IM 的费率项抵消。交叉相乘比较，避免循环小数取整影响临界值。
  const numerator = value.times(current.minus(next)), denominator = current.times(next);
  const error = new D(account.available).times(denominator).lt(numerator) ? '可用保证金不足以降低杠杆' : null;
  return { error, maxLeverage, additionalIM: numerator.div(denominator).toFixed() };
}

// 两腿会先后从挂单变成持仓。各自先取峰值，防止已成交腿的余额占用挤掉对冲腿。
// 已有仓位按同一标记价扣回，跨档时只扣原档实际占用，不按最终档平均分摊速算额。
function requiredForLeg(q: Quote, limit: Decimal, shares: Decimal, held: Decimal, leverage: Decimal,
  tiers: Tier[], feeBps: string): Decimal | null {
  const mark = shares.times(q.mark!), prior = held.times(q.mark!), total = prior.plus(mark);
  const previous = tiers[tierAt(tiers, prior)], current = tiers[tierAt(tiers, total)];
  if (!previous || !current) return null;
  const additionalMM = positionMM(total, current).minus(positionMM(prior, previous));
  const order = shares.times(limit);
  const fee = order.times(D.max(reserve, new D(feeBps).div(10000)));
  const loss = D.max(0, q.venue === 'GATE' ? order.minus(mark) : mark.minus(order));
  return D.max(orderIM(order, leverage), D.max(positionIM(mark, leverage), additionalMM).plus(fee)).plus(loss);
}

// Binance 市价开空无保护限价：挂单 IM 与手续费按较高价格上界估计，潜在空头浮亏按深度末档叠加滑点下界估计。
function requiredForMarketShort(q: Quote, refPrice: Decimal, shares: Decimal, held: Decimal, leverage: Decimal,
  tiers: Tier[], feeBps: string, slippageBps: string): Decimal | null {
  const mark = shares.times(q.mark!), prior = held.times(q.mark!), total = prior.plus(mark);
  const previous = tiers[tierAt(tiers, prior)], current = tiers[tierAt(tiers, total)];
  if (!previous || !current) return null;
  const additionalMM = positionMM(total, current).minus(positionMM(prior, previous));
  const slip = new D(slippageBps).div(10000);
  const high = shares.times(D.max(q.mark!, q.bid!, refPrice));
  const low = shares.times(D.max(0, refPrice.times(new D(1).minus(slip))));
  const fee = high.times(D.max(reserve, new D(feeBps).div(10000)));
  const loss = D.max(0, mark.minus(low));
  return D.max(orderIM(high, leverage), D.max(positionIM(mark, leverage), additionalMM).plus(fee)).plus(loss);
}

function margin(q: Quote, limit: string | null, plan: Plan, account: Account | null,
  remaining: Decimal, errors: string[], prior = new D(0), marketRef?: string | null,
  portfolio: Pick<Account, 'peerPositionsBySymbol'> | null = account): Margin | null {
  if (!q.rule || !q.mark) return null;
  if (!isLegacyVenue(q.venue)) {
    if (plan.action === 'open') errors.push(q.venue + ' 须使用通用双腿定价');
    return null;
  }
  const venue: LegacyVenue = q.venue;
  const opening = plan.action === 'open';
  const orderShares = new D(plan.qty);
  const totalShares = riskHeld(portfolio, legacyKoruSymbol(venue), opening ? prior.plus(orderShares) : orderShares);
  const value = totalShares.times(q.mark);
  const tiers = account?.risks[venue] ?? q.rule.tiers;
  const index = tierAt(tiers, value);
  if (index === -1) {
    if (opening) errors.push(venue + ' 总仓位超出风险档位');
    return null;
  }
  const tier = tiers[index];
  const leverage = account ? account.leverage[venue] : venue === 'GATE' ? plan.gateLeverage : plan.shortLeverage;
  const multiple = new D(leverage);
  if (!multiple.isInteger() || multiple.lt(1)) {
    if (opening) errors.push(venue + ' 杠杆无效');
    return null;
  }
  const hasPosition = !!account && !riskHeld(account, legacyKoruSymbol(venue), new D(account.positions[venue]).abs()).isZero();
  const positionMax = hasPosition ? account.positionMaxLeverage?.[venue] : undefined;
  if (opening && positionMax === null) errors.push(q.venue + ' 持仓杠杆上限无效，请刷新后核对');
  const maxLeverage = positionMax ? D.min(tier.leverage, positionMax).toFixed() : tier.leverage;
  const marketShort = q.venue === plan.short && usesMarketHedge(plan);
  if (opening) {
    // 空单实际成交可能优于保护价。容量与跨档检查同时考虑顶档与标记价格。
    const worst = D.max(q.mark, limit ?? marketRef ?? '0', q.venue === 'GATE' ? '0' : q.bid ?? '0');
    const maxIndex = tierAt(tiers, value.plus(remaining.times(worst.minus(q.mark))));
    if (maxIndex < 0 || (positionMax && multiple.gt(positionMax))
        || tiers.slice(index, maxIndex + 1).some(t => multiple.gt(t.leverage))) {
      errors.push(q.venue + ' 杠杆或委托名义额超出计划总仓位风险档位');
    }
    if (q.capacity !== null && remaining.times(worst).gt(q.capacity)) errors.push(q.venue + ' 剩余开仓容量不足');
  }
  const orderPrice = marketShort
    ? (marketRef ? D.max(q.mark, q.bid ?? '0', marketRef) : null)
    : (limit ? new D(limit) : null);
  const orderValue = orderPrice && orderShares.times(orderPrice);
  return {
    notional: value.toFixed(), tier: index + 1, maxLeverage, leverage,
    orderIM: !opening ? '0' : orderValue ? orderIM(orderValue, multiple).toFixed() : null,
    positionIM: positionIM(value, multiple).toFixed(),
    positionMM: positionMM(value, tier).toFixed(),
  };
}

type MarginCheck = Pick<Pricing, 'gateLimit' | 'shortLimit' | 'shortEstimate' | 'errors'> &
  Partial<Pick<Pricing, 'gate' | 'short' | 'orderIM' | 'positionIM' | 'positionMM' | 'requiredMargin'>>;

function checkMargin(result: MarginCheck, market: Market, plan: Plan, account: Account | null, remaining: Decimal, prior = new D(0),
  budget: string | null = account ? account.available : plan.capital,
  portfolio: Pick<Account, 'peerPositionsBySymbol'> | null = account) {
  const gate = result.gate = margin(market.gate, result.gateLimit, plan, account, remaining, result.errors, prior, undefined, portfolio);
  const short = result.short = margin(market.short, result.shortLimit, plan, account, remaining, result.errors, prior, result.shortEstimate, portfolio);
  if (!gate || !short) return;
  result.positionIM = new D(gate.positionIM).plus(short.positionIM).toFixed();
  result.positionMM = new D(gate.positionMM).plus(short.positionMM).toFixed();
  if (gate.orderIM === null || short.orderIM === null) return;
  result.orderIM = new D(gate.orderIM).plus(short.orderIM).toFixed();
  if (plan.action === 'close') return;
  const held = prior.plus(plan.qty).minus(remaining);
  const shortHeld = riskHeld(portfolio, legacyKoruSymbol(plan.short), held);
  const longNeed = requiredForLeg(
    market.gate, new D(result.gateLimit!), remaining, riskHeld(portfolio, legacyKoruSymbol('GATE'), held), new D(gate.leverage),
    account?.risks.GATE ?? market.gate.rule!.tiers, plan.feeBps,
  );
  const shortTiers = (isLegacyVenue(market.short.venue) ? account?.risks[market.short.venue] : undefined) ?? market.short.rule!.tiers;
  const shortNeed = usesMarketHedge(plan)
    ? requiredForMarketShort(
      market.short, new D(result.shortEstimate!), remaining, shortHeld, new D(short.leverage),
      shortTiers, plan.feeBps, plan.slippageBps,
    )
    : requiredForLeg(
      market.short, new D(result.shortLimit!), remaining, shortHeld, new D(short.leverage),
      shortTiers, plan.feeBps,
    );
  if (!longNeed || !shortNeed) {
    result.errors.push('无法核实已有仓位或计划仓位的保证金档位');
    return;
  }
  const required = longNeed.plus(shortNeed);
  result.requiredMargin = required.toFixed();
  if (budget === null ? account !== null : new D(budget).lt(required)) result.errors.push('可用保证金不足（含剩余计划和最坏成交浮亏）');
}

// A quote failure can short-circuit normal pricing before it computes margin.
// Use the visible prices and marks as a veto only. Never derive an executable price here.
export function koruWaitRisk(market: Market, plan: Plan, account: Account | null, done: string, base = '0',
  partial?: { available?: string; risks: Account['risks']; peerPositionsBySymbol?: Account['peerPositionsBySymbol'] }) {
  const { gate, short } = market;
  if (gate.venue !== 'GATE' || short.venue !== plan.short || !gate.mark || !short.mark ||
      !gate.rule || !short.rule || [gate, short].some(q => q.halted || (q.error && !q.bookUnavailable) ||
        (q.capacityError && !q.capacityUnavailable))) return '行情或合约规则不可用，请核对';
  if (plan.mode === 'rpi' && (plan.makerLeg === 'B' ? short : gate).rule?.supportRpi !== true) return '挂单腿未确认支持 RPI';
  const bid = short.bid ?? short.mark;
  const risk: MarginCheck = {
    errors: [], gateLimit: D.max((isMakerMode(plan.mode) && plan.makerLeg !== 'B' ? gate.bid : gate.ask) ?? gate.mark, gate.mark).toFixed(),
    shortLimit: usesMarketHedge(plan) ? null : bid, shortEstimate: bid,
  };
  const withTiers = (q: Quote, venue: LegacyVenue) => {
    const tiers = partial?.risks[venue];
    return tiers ? { ...q, rule: { ...q.rule!, tiers } } : q;
  };
  checkMargin(risk, { gate: withTiers(gate, 'GATE'), short: withTiers({ ...short, bid }, plan.short) },
    plan, account, new D(plan.qty).minus(done), new D(base), account?.available ?? partial?.available ?? null, account ?? partial ?? null);
  return risk.errors[0] ?? (risk.requiredMargin == null ? '无法核实剩余计划保证金' : undefined);
}

const baseSegments = new WeakMap<PricingBase, { venueMismatch: boolean; post: string[] }>();

export function computePricing(market: Market, plan: Plan, account: Account | null, done = '0', base = '0'): PricingBase {
  const { gate, short } = market;
  const opening = plan.action === 'open';
  const post: string[] = [];
  const result: Pricing = {
    errors: post, waitForSpread: false, expiresAt: Math.min(expires(gate, opening), expires(short, opening), account ? account.at + 6000 : Infinity),
    next: '0', batches: null, step: null, gateLimit: null, shortLimit: null, shortEstimate: null, worstBps: null, open: null, close: null,
    gate: null, short: null, orderIM: null, positionIM: null, positionMM: null, requiredMargin: opening ? null : '0',
    roundTripFee: null, roundTripPnl: null, dividendPnl: new D(plan.dividend).times(plan.qty).toFixed(),
  };
  const venueMismatch = gate.venue !== 'GATE' || short.venue !== plan.short;
  const finish = (belowSpread: boolean): PricingBase => {
    const pre: string[] = [];
    if (venueMismatch) pre.push('行情与委托组合不一致');
    if (Math.abs(gate.at - short.at) > 2000) pre.push('两腿盘口时间差超过 2 秒');
    const staticErrors = [...quoteStaticErrors(gate, opening), ...quoteStaticErrors(short, opening), ...pre, ...post];
    result.errors = [...staticErrors];
    const base: PricingBase = { pricing: result, belowSpread, opening, staticErrors };
    baseSegments.set(base, { venueMismatch, post });
    return base;
  };
  const remaining = new D(plan.qty).minus(done);
  const prior = opening ? new D(base) : new D(0);
  if (opening && (!prior.isFinite() || prior.lt(0))) {
    post.push('实际持仓与本次开仓进度不一致');
    return finish(false);
  }
  const maker = isMakerMode(plan.mode);
  if (plan.mode === 'rpi' && gate.rule?.supportRpi !== true) post.push('未确认 Gate KORU 支持 RPI 挂单');
  if (!maker && !isFokMode(plan.mode)) {
    post.push('执行模式无效');
    return finish(false);
  }
  if (account) {
    if (account.openOrders.length) post.push('仍有未完成委托');
    const long = new D(account.positions.GATE), hedge = new D(account.positions[plan.short]).neg();
    const other = new D(account.positions[plan.short === 'BINANCE' ? 'OKX' : 'BINANCE']);
    if (opening) {
      if (account.openBlocked) post.push(account.openBlocked);
      const expected = prior.plus(done);
      if (!other.isZero() || !long.eq(expected) || !hedge.eq(expected)) post.push('实际持仓与本次开仓进度不一致');
      if (!new D(plan.gateLeverage).eq(account.leverage.GATE) || !new D(plan.shortLeverage).eq(account.leverage[plan.short])) {
        post.push('实际杠杆已变化');
      }
    } else if (long.lt(remaining) || hedge.lt(remaining)) post.push('超出可平仓位');
  }
  if (!gate.rule || !short.rule || !gate.ask || !gate.bid || !short.ask || !short.bid) return finish(false);
  const [buy, sell] = opening ? [gate, short] : [short, gate];
  const slip = new D(plan.slippageBps).div(10000);
  const maxBuy = down(new D(buy.ask!).times(slip.plus(1)), buy.rule!.tick);
  const minSell = up(new D(sell.bid!).times(new D(1).minus(slip)), sell.rule!.tick);
  // 挂单买价可能低于 Gate 卖一。按对冲滑点下限反推最低可能挂价，给每个后续批次预留起订量。
  const minGate = maker && opening ? minMakerPrice(gate, plan, minSell) : new D(gate.ask);
  const minShort = opening && usesMarketHedge(plan) && short.mark ? D.min(minSell, short.mark) : minSell;
  const qty = batchSize(result, plan, remaining, gate.rule, short.rule, minGate, minShort);
  if (!qty) return finish(false);
  if (!opening && account) {
    const min = D.max(gate.rule.min, short.rule.min);
    const left = [new D(account.positions.GATE), new D(account.positions[plan.short]).neg()].map(held => held.minus(remaining));
    if (left.some(n => n.gt(0) && (n.lt(min) || !n.mod(result.step!).isZero()))) {
      post.push('部分平仓后余量不足最小委托量或不符合共同步长，请调整股数或全部平仓');
    }
  }
  const gateBuy = fill(gate.asks, qty), gateSell = fill(gate.bids, qty);
  const shortSell = fill(short.bids, qty), shortBuy = fill(short.asks, qty);
  result.open = trade(gateBuy, shortSell, true, qty, plan.feeBps);
  result.close = trade(gateSell, shortBuy, false, qty, plan.feeBps);
  if (result.open && result.close) {
    result.roundTripFee = new D(result.open.fee).plus(result.close.fee).toFixed();
    result.roundTripPnl = new D(result.open.gross).plus(result.close.gross).minus(result.roundTripFee).toFixed();
  }
  const [buyer, seller] = opening ? [gateBuy, shortSell] : [shortBuy, gateSell];
  let below = false;
  if (maker) {
    if (!venueMismatch) makerLimits(result, market, plan, opening ? shortSell : shortBuy, opening ? minSell : maxBuy);
  } else if (!buyer || !seller) marketIssue(result, '所选方向盘口深度不足以覆盖整批');
  else below = fokLimits(result, plan, buyer, seller, buy.rule!.tick, sell.rule!.tick, maxBuy, minSell);
  checkMargin(result, market, plan, account, remaining, prior);
  return finish(below);
}

export function evaluatePricing(base: PricingBase, market: Market, account: Account | null, now: number): Pricing {
  const { gate, short } = market;
  const result = { ...base.pricing, errors: [] as string[], waitForSpread: false };
  const { errors } = result;
  quoteErrors(gate, now, base.opening, result);
  quoteErrors(short, now, base.opening, result);
  const seg = baseSegments.get(base);
  if (seg) {
    const depth = temporary.get(base.pricing);
    if (depth) temporary.set(result, (temporary.get(result) ?? 0) + depth);
    if (seg.venueMismatch) errors.push('行情与委托组合不一致');
    if (Math.abs(gate.at - short.at) > 2000) marketIssue(result, '两腿盘口时间差超过 2 秒');
    if (account && stale(account.at, now, 6000)) errors.push('账户现场已过期');
    errors.push(...seg.post);
  } else {
    let index = quoteStaticErrors(gate, base.opening).length + quoteStaticErrors(short, base.opening).length;
    if (base.staticErrors[index] === '行情与委托组合不一致') errors.push(base.staticErrors[index++]!);
    if (base.staticErrors[index] === '两腿盘口时间差超过 2 秒') index++;
    if (Math.abs(gate.at - short.at) > 2000) errors.push('两腿盘口时间差超过 2 秒');
    if (account && stale(account.at, now, 6000)) errors.push('账户现场已过期');
    errors.push(...base.staticErrors.slice(index));
  }
  if (base.belowSpread) {
    result.waitForSpread = errors.length === 0;
    marketIssue(result, '最坏成交价差低于最低价差');
  }
  return result;
}

export function pricePlan(market: Market, plan: Plan, now: number, account: Account | null, done = '0', base = '0'): Pricing {
  return evaluatePricing(computePricing(market, plan, account, done, base), market, account, now);
}

export type MakerWithdrawReason = 'stale' | 'risk' | 'spread-or-depth' | 'cross-book' | 'adverse-price';
export type MakerDecision =
  | { action: 'withdraw'; reason: MakerWithdrawReason; targetPrice: string | null; shortEstimate: string | null }
  | { action: 'hold'; targetPrice: string; shortEstimate: string }
  | { action: 'chase'; targetPrice: string; shortEstimate: string };

function classifyHedgeErrors(errors: string[]): MakerWithdrawReason {
  const isDepth = (e: string) => e === '原保护价内对冲深度不足' || e === '对冲盘口深度不足以覆盖市价对冲';
  const isStale = (e: string) => e.includes('过期') || e.includes('缺失') || e === '对冲盘口或标记价无效';
  if (errors.some(e => !isDepth(e) && !isStale(e))) return 'risk';
  if (errors.some(isStale)) return 'stale';
  return 'spread-or-depth';
}

// 账户已核对归属且只移除了本张挂单。remaining 包括未对冲的增量，故 Gate 只需检查尚未成交部分。
// 挂单 IM 已冻结，空腿按剩余全部敞口查可用额。区分不利/穿价/风控立即撤单与有利落后追价。
export function evaluateMaker(market: Market, plan: Plan, now: number, account: Account,
  makerPrice: string, originalLimit: string | null, remaining: string, base = '0', pace?: MakerPace): MakerDecision {
  const { gate, short } = market, opening = plan.action === 'open';
  const withdraw = (reason: MakerWithdrawReason, targetPrice: string | null = null, shortEstimate: string | null = null): MakerDecision =>
    ({ action: 'withdraw', reason, targetPrice, shortEstimate });
  if (!isMakerMode(plan.mode) || gate.venue !== 'GATE' || short.venue !== plan.short
      || !gate.rule || (plan.mode === 'rpi' && gate.rule.supportRpi !== true) || !short.rule || account.openOrders.length) {
    return withdraw('risk');
  }
  if (account.at > now || stale(account.at, now, 6000) || Math.abs(gate.at - short.at) > 2000
      || quoteErrors(gate, now, opening).length || quoteErrors(short, now, opening).length) {
    return withdraw('stale');
  }
  const shares = new D(remaining), held = new D(account.positions.GATE), covered = new D(account.positions[plan.short]).neg();
  const other = new D(account.positions[plan.short === 'BINANCE' ? 'OKX' : 'BINANCE']);
  const prior = opening ? new D(base) : new D(0);
  const unhedged = opening ? held.minus(covered) : covered.minus(held);
  const outstanding = shares.minus(unhedged);
  if (!prior.isFinite() || prior.lt(0) || !other.isZero() || held.lt(0) || covered.lt(0)
      || (opening && covered.lt(prior)) || unhedged.lt(0) || !outstanding.gt(0) || shares.gt(plan.slice)
      || !outstanding.mod(gate.rule.step).isZero() || outstanding.gt(gate.rule.maxLimit)) {
    return withdraw('risk');
  }
  const currentPrice = new D(makerPrice);
  const rawAccount = account;
  let hedgeAccount = account;
  if (opening) {
    const errors: string[] = [];
    if (account.openBlocked || held.plus(outstanding).gt(prior.plus(plan.qty)) || !new D(account.leverage.GATE).eq(plan.gateLeverage)
        || !margin(gate, makerPrice, plan, account, outstanding, errors, prior) || errors.length) {
      return withdraw('risk');
    }
    // Only the live order IM has been frozen. Reserve any excess needed on conversion
    // to a position (fees, mark loss, tier change) before testing the hedge budget.
    const leverage = new D(account.leverage.GATE);
    const need = requiredForLeg(gate, currentPrice, outstanding, riskHeld(account, legacyKoruSymbol('GATE'), held),
      leverage, account.risks.GATE ?? gate.rule.tiers, plan.feeBps);
    if (!need) return withdraw('risk');
    const extra = D.max(0, need.minus(orderIM(outstanding.times(currentPrice), leverage)));
    hedgeAccount = { ...account, available: new D(account.available).minus(extra).toFixed() };
  } else if (outstanding.gt(held)) return withdraw('risk');

  const depth = fill(opening ? short.bids : short.asks, shares);
  if (!depth) return withdraw('spread-or-depth');
  const last = (opening ? down : up)(depth.last, short.rule.tick);
  const lastStr = last.toFixed();
  const bound = makerGateBound(gate, plan, last);
  if (!bound.gt(0)) return withdraw('spread-or-depth', null, lastStr);
  const targetStr = bound.toFixed();

  // 触及或越过 Gate 对侧一档时必须 0ms 立即撤单，避免成为吃单或被搓合穿透。
  if (opening ? currentPrice.gte(gate.ask!) : currentPrice.lte(gate.bid!)) {
    return withdraw('cross-book', targetStr, lastStr);
  }
  // 不利偏移（开仓挂价高于当前允许上限、平仓挂价低于当前允许下限）：0ms 立即撤单。
  if (opening ? currentPrice.gt(bound) : currentPrice.lt(bound)) {
    return withdraw('adverse-price', targetStr, lastStr);
  }

  const slip = new D(plan.slippageBps).div(10000);
  const slipLimit = opening
    ? up(new D(short.bid!).times(new D(1).minus(slip)), short.rule.tick)
    : down(new D(short.ask!).times(slip.plus(1)), short.rule.tick);

  if (usesMarketHedge(plan)) {
    if (opening ? last.lt(slipLimit) : last.gt(slipLimit)) return withdraw('spread-or-depth', targetStr, lastStr);
    const errors = checkMarketHedge(short, plan, now, remaining, hedgeAccount);
    if (errors.length) return withdraw(classifyHedgeErrors(errors), targetStr, lastStr);
  } else {
    if (!originalLimit) return withdraw('risk', targetStr, lastStr);
    const limit = makerHedgeLimit(short, plan, makerPrice, originalLimit);
    const errors = checkHedge(short, plan, now, remaining, limit, hedgeAccount);
    if (errors.length) return withdraw(classifyHedgeErrors(errors), targetStr, lastStr);
  }

  const target = makerTarget(gate, plan, bound, pace, currentPrice);
  if (target.eq(currentPrice)) return { action: 'hold', targetPrice: target.toFixed(), shortEstimate: lastStr };

  // 有利/跟随追价：先确认新目标价在当前账户风控与保护价下可重挂，避免撤掉安全挂单后无法重挂。
  if (opening) {
    const chaseErrors: string[] = [];
    if (!margin(gate, target.toFixed(), plan, rawAccount, outstanding, chaseErrors, prior) || chaseErrors.length) {
      return { action: 'hold', targetPrice: target.toFixed(), shortEstimate: lastStr };
    }
    const leverage = new D(rawAccount.leverage.GATE);
    const nextNeed = requiredForLeg(gate, target, outstanding, riskHeld(rawAccount, legacyKoruSymbol('GATE'), held),
      leverage, rawAccount.risks.GATE ?? gate.rule.tiers, plan.feeBps);
    if (!nextNeed) return { action: 'hold', targetPrice: target.toFixed(), shortEstimate: lastStr };
    const nextExtra = D.max(0, nextNeed.minus(orderIM(outstanding.times(currentPrice), leverage)));
    const nextAccount = { ...rawAccount, available: new D(rawAccount.available).minus(nextExtra).toFixed() };
    if (usesMarketHedge(plan)) {
      if (checkMarketHedge(short, plan, now, remaining, nextAccount).length) {
        return { action: 'hold', targetPrice: target.toFixed(), shortEstimate: lastStr };
      }
    } else {
      const nextHedge = makerHedgeLimit(short, plan, target.toFixed(), slipLimit.toFixed());
      if (last.lt(nextHedge) || checkHedge(short, plan, now, remaining, nextHedge, nextAccount).length) {
        return { action: 'hold', targetPrice: target.toFixed(), shortEstimate: lastStr };
      }
    }
  } else if (!usesMarketHedge(plan)) {
    const nextHedge = makerHedgeLimit(short, plan, target.toFixed(), slipLimit.toFixed());
    if (last.gt(nextHedge) || checkHedge(short, plan, now, remaining, nextHedge, hedgeAccount).length) {
      return { action: 'hold', targetPrice: target.toFixed(), shortEstimate: lastStr };
    }
  }
  if (opening && usesQueuePricing(plan)) {
    // 主动撤单前以释放本张未成交冻结额后的预算试算完整剩余计划。这里只能否决追价，
    // 实际续挂仍按原单核清后的新账户和盘口重新计算，不能把试算的释放额用于发单。
    const hold = { action: 'hold', targetPrice: makerPrice, shortEstimate: lastStr } as const;
    if (!unhedged.isZero()) return hold;
    const frozen = orderIM(outstanding.times(currentPrice), new D(rawAccount.leverage.GATE));
    const afterCancel = { ...rawAccount, available: frozen.plus(rawAccount.available).toFixed() };
    const next = priceMakerOrder(market, plan, now, afterCancel, covered.minus(prior).toFixed(), base, remaining, pace);
    if (next.kind !== 'ready' || next.pricing.gateLimit !== target.toFixed() || new D(next.pricing.next).lt(outstanding)) return hold;
  }
  return { action: 'chase', targetPrice: target.toFixed(), shortEstimate: lastStr };
}

export function trackMaker(market: Market, plan: Plan, now: number, account: Account,
  makerPrice: string, originalLimit: string | null, remaining: string, base = '0'): boolean {
  const decision = evaluateMaker(market, plan, now, account, makerPrice, originalLimit, remaining, base);
  return decision.action === 'hold' && new D(decision.targetPrice).eq(makerPrice);
}

export type MakerOrderPlan =
  | { kind: 'ready'; pricing: Pricing }
  | { kind: 'batch-done' }
  | { kind: 'wait-market'; reason: string }
  | { kind: 'error'; error: string; marginOnly?: boolean };

// 批内续挂拆量与定价：按真实 plan.slice 校验尾部可分性，区分“本批余量并入下批”“盘口瞬时等待”与“硬风控暂停”。
export function priceMakerOrder(market: Market, plan: Plan, now: number, account: Account,
  done: string, base: string, batchLeft: string, pace?: MakerPace): MakerOrderPlan {
  const { gate, short } = market, opening = plan.action === 'open';
  if (!isMakerMode(plan.mode)) return { kind: 'error', error: '执行模式无效' };
  if (gate.venue !== 'GATE' || short.venue !== plan.short) return { kind: 'error', error: '行情与委托组合不一致' };
  const planRemaining = new D(plan.qty).minus(done);
  if (!planRemaining.gt(0)) return { kind: 'batch-done' };
  const prior = opening ? new D(base) : new D(0);
  if (opening && (!prior.isFinite() || prior.lt(0))) return { kind: 'error', error: '实际持仓与本次开仓进度不一致' };
  if (account.at > now || stale(account.at, now, 6000)) return { kind: 'error', error: '账户现场已过期' };
  if (account.openOrders.length) return { kind: 'error', error: '仍有未完成委托' };
  const long = new D(account.positions.GATE), hedge = new D(account.positions[plan.short]).neg();
  const other = new D(account.positions[plan.short === 'BINANCE' ? 'OKX' : 'BINANCE']);
  if (opening) {
    if (account.openBlocked) return { kind: 'error', error: account.openBlocked };
    const expected = prior.plus(done);
    if (!other.isZero() || !long.eq(expected) || !hedge.eq(expected)) return { kind: 'error', error: '实际持仓与本次开仓进度不一致' };
    if (!new D(plan.gateLeverage).eq(account.leverage.GATE) || !new D(plan.shortLeverage).eq(account.leverage[plan.short])) {
      return { kind: 'error', error: '实际杠杆已变化' };
    }
  } else if (long.lt(planRemaining) || hedge.lt(planRemaining)) {
    return { kind: 'error', error: '超出可平仓位' };
  }

  for (const q of [gate, short]) {
    if (q.error) return { kind: 'error', error: q.venue + ' ' + q.error };
    if (!q.rule || stale(q.ruleAt, now, 30_000)) return { kind: 'error', error: q.venue + ' 规则缺失或过期' };
    if (!q.mark || stale(q.markAt, now, 12_000)) return { kind: 'error', error: q.venue + ' 标记价缺失或过期' };
    if (opening && (q.capacityError || stale(q.capacityAt, now, 6000))) {
      return { kind: 'error', error: q.venue + ' ' + (q.capacityError ?? '开仓容量过期') };
    }
  }
  if (plan.mode === 'rpi' && gate.rule!.supportRpi !== true) return { kind: 'error', error: '未确认 Gate KORU 支持 RPI 挂单' };

  for (const q of [gate, short]) {
    if (!q.bid || !q.ask || stale(q.at, now, 6000)) return { kind: 'wait-market', reason: q.venue + ' 盘口缺失或过期' };
  }
  if (Math.abs(gate.at - short.at) > 2000) return { kind: 'wait-market', reason: '两腿盘口时间差超过 2 秒' };

  const step = jointStep(gate.rule!, short.rule!);
  const slice = new D(plan.slice);
  if (!planRemaining.mod(step).isZero() || !slice.gt(0) || !slice.mod(step).isZero()) {
    return { kind: 'error', error: '每批与剩余股数须为共同步长 ' + step + ' 的正整数倍' };
  }
  const [buy, sell] = opening ? [gate, short] : [short, gate];
  const slip = new D(plan.slippageBps).div(10000);
  const maxBuy = down(new D(buy.ask!).times(slip.plus(1)), buy.rule!.tick);
  const minSell = up(new D(sell.bid!).times(new D(1).minus(slip)), sell.rule!.tick);
  const minGate = opening ? minMakerPrice(gate, plan, minSell, pace) : new D(gate.ask!);
  const minShort = opening && usesMarketHedge(plan) && short.mark ? D.min(minSell, short.mark) : minSell;
  const minOrder = up(D.max(minimum(gate.rule!, minGate, opening), minimum(short.rule!, minShort, opening)), step);
  const maxSingle = usesMarketHedge(plan)
    ? down(D.min(gate.rule!.maxLimit, short.rule!.maxMarket), step)
    : down(D.min(gate.rule!.maxLimit, short.rule!.maxLimit), step);

  if (!maxSingle.gt(0) || planRemaining.lt(minOrder)) {
    return { kind: 'error', error: '无法按每批上限拆分，每批至少 ' + minOrder.toFixed() + ' 股（含最低名义额）' };
  }
  if (!opening) {
    const minClose = D.max(gate.rule!.min, short.rule!.min);
    const left = [long, hedge].map(held => held.minus(planRemaining));
    if (left.some(n => n.gt(0) && (n.lt(minClose) || !n.mod(step).isZero()))) {
      return { kind: 'error', error: '部分平仓后余量不足最小委托量或不符合共同步长，请调整股数或全部平仓' };
    }
  }

  let candidate = down(D.min(new D(batchLeft), planRemaining, slice, maxSingle), step);
  if (candidate.lt(minOrder)) return { kind: 'batch-done' };
  const tail = planRemaining.minus(candidate);
  if (tail.gt(0)) {
    const tailBatches = tail.div(slice).ceil();
    if (tailBatches.times(minOrder).gt(tail) || tailBatches.gt(Number.MAX_SAFE_INTEGER)) {
      const shrunk = down(planRemaining.minus(tailBatches.times(minOrder)), step);
      if (shrunk.gte(minOrder)) {
        candidate = shrunk;
      } else {
        const fullBatches = planRemaining.div(slice).ceil();
        if (fullBatches.times(minOrder).lte(planRemaining) && fullBatches.lte(Number.MAX_SAFE_INTEGER)) {
          return { kind: 'batch-done' };
        }
        return { kind: 'error', error: '无法按每批上限拆分，每批至少 ' + minOrder.toFixed() + ' 股（含最低名义额）' };
      }
    }
  }
  if (usesMarketHedge(plan)) {
    if (candidate.gt(gate.rule!.maxLimit)) return { kind: 'error', error: '单笔超过限价单上限，请调低每批股数' };
    if (candidate.gt(short.rule!.maxMarket)) return { kind: 'error', error: '单笔超过市价单上限，请调低每批股数' };
  } else if (candidate.gt(D.min(gate.rule!.maxLimit, short.rule!.maxLimit))) {
    return { kind: 'error', error: '单笔超过限价单上限，请调低每批股数' };
  }

  const result: Pricing = {
    errors: [], waitForSpread: false, expiresAt: Math.min(expires(gate, opening), expires(short, opening), account.at + 6000),
    next: candidate.toFixed(), batches: planRemaining.div(slice).ceil().toNumber(), step,
    gateLimit: null, shortLimit: null, shortEstimate: null, worstBps: null, open: null, close: null,
    gate: null, short: null, orderIM: null, positionIM: null, positionMM: null, requiredMargin: opening ? null : '0',
    roundTripFee: null, roundTripPnl: null, dividendPnl: new D(plan.dividend).times(plan.qty).toFixed(),
  };
  const gateBuy = fill(gate.asks, candidate), gateSell = fill(gate.bids, candidate);
  const shortSell = fill(short.bids, candidate), shortBuy = fill(short.asks, candidate);
  result.open = trade(gateBuy, shortSell, true, candidate, plan.feeBps);
  result.close = trade(gateSell, shortBuy, false, candidate, plan.feeBps);
  if (result.open && result.close) {
    result.roundTripFee = new D(result.open.fee).plus(result.close.fee).toFixed();
    result.roundTripPnl = new D(result.open.gross).plus(result.close.gross).minus(result.roundTripFee).toFixed();
  }
  makerLimits(result, market, plan, opening ? shortSell : shortBuy, opening ? minSell : maxBuy, pace);
  const marketOnlyErrors = [...result.errors];
  const hadLimitError = marketOnlyErrors.length > 0;
  // 盘口深度或滑点暂不足时，仍以当前最优侧参考价复核硬风控（杠杆/风险档/容量），避免在账户已异常时盲等盘口。
  if (hadLimitError) {
    const fallbackGate = opening ? gate.bid! : gate.ask!;
    const fallbackShort = opening ? short.bid! : short.ask!;
    const riskCheck: Pricing = { ...result, errors: [], gateLimit: fallbackGate, shortLimit: usesMarketHedge(plan) ? null : fallbackShort, shortEstimate: fallbackShort };
    checkMargin(riskCheck, market, plan, account, planRemaining, prior);
    if (riskCheck.errors.length) {
      const marginOnly = riskCheck.errors.every(e => e.startsWith('可用保证金不足'));
      return { kind: 'error', error: riskCheck.errors[0], marginOnly };
    }
    return { kind: 'wait-market', reason: marketOnlyErrors[0] };
  }
  checkMargin(result, market, plan, account, planRemaining, prior);
  if (result.errors.length) {
    const marginOnly = result.errors.every(e => e.startsWith('可用保证金不足'));
    return { kind: 'error', error: result.errors[0], marginOnly };
  }
  if (!result.gateLimit || (!usesMarketHedge(plan) && !result.shortLimit)) {
    return { kind: 'wait-market', reason: '本批暂未取得有效挂单价' };
  }
  return { kind: 'ready', pricing: result };
}

// 首腿已成交，按该笔增量核实对冲腿。不因 Gate 盘口变化重新分配价差余量。
export function checkHedge(market: Market | Quote, plan: Plan, now: number, qty: string, shortLimit: string, account?: Account): string[] {
  const q = 'short' in market ? market.short : market;
  const opening = plan.action === 'open';
  const errors = quoteErrors(q, now, opening);
  if (q.venue !== plan.short) errors.push('对冲场所不匹配');
  if (!q.rule || !q.mark || !q.bid || !q.ask) return errors;
  const limit = new D(shortLimit), shares = new D(qty);
  if (!limit.gt(0) || !limit.mod(q.rule.tick).isZero() || !shares.mod(q.rule.step).isZero()
    || shares.lt(minimum(q.rule, limit, opening)) || shares.gt(q.rule.maxLimit)) {
    errors.push('对冲腿数量或保护价不符合最新规则');
  }
  const value = fill(opening ? q.bids : q.asks, shares);
  if (!value || (opening ? value.last.lt(limit) : value.last.gt(limit))) errors.push('原保护价内对冲深度不足');
  if (isMakerMode(plan.mode) && account) {
    if (opening && (account.openBlocked || !new D(account.leverage[plan.short]).eq(plan.shortLeverage))) {
      errors.push('空腿账户风险或杠杆已变化');
    }
    if (!opening && new D(account.positions[plan.short]).neg().lt(shares)) errors.push('对冲数量超出实际可平空仓');
  }
  if (opening) {
    const worst = shares.times(D.max(q.mark, q.bid, limit));
    if (q.capacity !== null && worst.gt(q.capacity)) errors.push('对冲腿开仓容量不足');
    // 只计算已持有空仓 + 本次首腿实际成交量，未来批次不能阻止当前批次减险。
    const held = riskHeld(account, legacyKoruSymbol(plan.short), account ? new D(account.positions[plan.short]).neg() : new D(0));
    const multiple = new D(account ? account.leverage[plan.short] : plan.shortLeverage);
    const tiers = account?.risks[plan.short] ?? q.rule.tiers;
    const positionMax = account && !held.isZero() ? account.positionMaxLeverage?.[plan.short] : undefined;
    const total = held.plus(shares).times(q.mark);
    const first = tierAt(tiers, total), last = tierAt(tiers, held.times(q.mark).plus(worst));
    if (held.lt(0) || first < 0 || last < 0 || positionMax === null
        || (positionMax && multiple.gt(positionMax))
        || tiers.slice(first, last + 1).some(t => multiple.gt(t.leverage))) {
      errors.push('对冲腿风险档位或杠杆已变化');
    }
    if (account) {
      const required = requiredForLeg(q, limit, shares, held, multiple, tiers, plan.feeBps);
      if (!required) errors.push('无法核实对冲腿保证金档位');
      else if (new D(account.available).lt(required)) errors.push('对冲腿可用保证金不足');
    }
  }
  return errors;
}

// A reservation cannot satisfy requireOwned or settle a batch.
export type MarketHedgeRisk = Pick<Account, 'openBlocked' | 'leverage' | 'positions' | 'risks' | 'positionMaxLeverage' | 'available' | 'peerPositionsBySymbol'>;

export function makerOrderIM(qty: string, price: string, leverage: string): string {
  return orderIM(new D(qty).times(price), new D(leverage)).toFixed();
}

export function makerFilledGateCost(gate: Quote, plan: Plan, account: Account, price: string, filledQty: string): string | null {
  if (plan.action === 'close') return '0';
  if (gate.venue !== 'GATE' || !gate.rule || !gate.mark) return null;
  const shares = new D(filledQty), held = riskHeld(account, legacyKoruSymbol('GATE'), new D(account.positions.GATE)), leverage = new D(account.leverage.GATE);
  const tiers = account.risks.GATE ?? gate.rule.tiers;
  return requiredForLeg(gate, new D(price), shares, held, leverage, tiers, plan.feeBps)?.toFixed() ?? null;
}

export function makerReservation(gate: Quote, plan: Plan, account: Account, limit: string, remaining: string) {
  if (plan.action === 'close') return '0';
  if (!usesMarketHedge(plan) || gate.venue !== 'GATE' || !gate.rule || !gate.mark) return null;
  // Include the full maker even when the original position was flat.
  const shares = new D(remaining), held = riskHeld(account, legacyKoruSymbol('GATE'), new D(account.positions.GATE)), leverage = new D(account.leverage.GATE);
  const tiers = account.risks.GATE ?? gate.rule.tiers;
  const first = tierAt(tiers, held.times(gate.mark));
  const last = tierAt(tiers, held.times(gate.mark).plus(shares.times(D.max(limit, gate.mark))));
  if (first < 0 || last < 0 || tiers.slice(first, last + 1).some(t => leverage.gt(t.leverage))) return null;
  return requiredForLeg(gate, new D(limit), shares, held, leverage, tiers, plan.feeBps)?.toFixed() ?? null;
}

// Charge only adverse changes. The Gate reserve already covers every new
// long. Each completed short also needs revaluation after its initial debit.
export function reserveChange(m: Market, base: Account, priorGate: string, lowShort: string, heldShort: string) {
  let loss = new D(0);
  for (const [q, prior, shares] of [
    [m.gate, priorGate, riskHeld(base, legacyKoruSymbol('GATE'), new D(base.positions.GATE))],
    [m.short, lowShort, riskHeld(base, legacyKoruSymbol('BINANCE'), new D(heldShort).neg())],
  ] as const) {
    if (shares.isZero()) continue;
    if (!q.mark || !q.rule || shares.lt(0) || !isLegacyVenue(q.venue)) return null;
    const from = shares.times(prior), to = shares.times(q.mark);
    if (from.eq(to)) continue;
    const tiers = base.risks[q.venue] ?? q.rule.tiers;
    const first = tiers[tierAt(tiers, from)], last = tiers[tierAt(tiers, to)];
    const leverage = new D(base.leverage[q.venue]);
    if (!first || !last || leverage.gt(last.leverage)) return null;
    const im = positionIM(to, leverage).minus(positionIM(from, leverage));
    const mm = positionMM(to, last).minus(positionMM(from, first));
    loss = loss.plus(D.max(0, im, mm)).plus(D.max(0, q.venue === 'GATE' ? from.minus(to) : to.minus(from)));
  }
  return loss.toFixed();
}

export function marketHedgeDebit(q: Quote, plan: Plan, risk: MarketHedgeRisk, qty: string, average: string | null) {
  if (plan.action === 'close') return '0';
  const shares = new D(qty), depth = fill(q.bids, shares);
  if (!average || !depth || !q.mark || !q.bid || !q.rule) return null;
  const held = riskHeld(risk, legacyKoruSymbol('BINANCE'), new D(risk.positions.BINANCE).neg()), leverage = new D(risk.leverage.BINANCE);
  const tiers = risk.risks.BINANCE ?? q.rule.tiers;
  // High sale prices increase notional, low ones increase loss at the mark.
  return requiredForMarketShort({ ...q, bid: D.max(q.bid, average).toFixed() }, D.min(depth.last, average),
    shares, held, leverage, tiers, plan.feeBps, plan.slippageBps)?.toFixed() ?? null;
}

// Gate 挂单已成交后的 Binance 市价对冲复核：不再因价格越过 spreadBps/slippageBps 拒单，
// 但仍严格核对行情新鲜度、规则与数量步长/最小名义额/maxMarket、盘口深度覆盖、持仓与保证金/风险档位/容量。
export function checkMarketHedge(market: Market | Quote, plan: Plan, now: number, qty: string, account?: MarketHedgeRisk): string[] {
  const q = 'short' in market ? market.short : market;
  const opening = plan.action === 'open';
  const errors = quoteErrors(q, now, opening);
  if (!usesMarketHedge(plan) || q.venue !== plan.short) errors.push('对冲场所或模式不匹配');
  if (!q.rule || !q.mark || !q.bid || !q.ask || !new D(q.mark).gt(0) || !new D(q.bid).gt(0) || !new D(q.ask).gt(0)) {
    if (!errors.length) errors.push('对冲盘口或标记价无效');
    return errors;
  }
  const shares = new D(qty);
  if (!shares.isFinite() || !shares.gt(0) || !shares.mod(q.rule.step).isZero()
    || shares.lt(q.rule.min) || shares.gt(q.rule.maxMarket)) {
    errors.push('对冲腿数量不符合市价单最新规则');
  }
  const value = shares.isFinite() && shares.gt(0) ? fill(opening ? q.bids : q.asks, shares) : null;
  if (!value) errors.push('对冲盘口深度不足以覆盖市价对冲');
  if (opening && shares.isFinite() && shares.gt(0)) {
    const minPrice = D.min(q.mark, q.bid, value?.last ?? q.bid);
    if (!minPrice.gt(0) || shares.lt(minimum(q.rule, minPrice, true))) errors.push('对冲腿数量低于市价单最小名义额');
  }
  if (account) {
    if (opening && (account.openBlocked || !new D(account.leverage[plan.short]).eq(plan.shortLeverage))) {
      errors.push('空腿账户风险或杠杆已变化');
    }
    if (!opening && new D(account.positions[plan.short]).neg().lt(shares)) errors.push('对冲数量超出实际可平空仓');
  }
  if (opening && shares.isFinite() && shares.gt(0)) {
    const refPrice = value?.last ?? new D(q.bid);
    const worst = shares.times(D.max(q.mark, q.bid, refPrice));
    if (q.capacity !== null && worst.gt(q.capacity)) errors.push('对冲腿开仓容量不足');
    const held = riskHeld(account, legacyKoruSymbol(plan.short), account ? new D(account.positions[plan.short]).neg() : new D(0));
    const multiple = new D(account ? account.leverage[plan.short] : plan.shortLeverage);
    const tiers = account?.risks[plan.short] ?? q.rule.tiers;
    const positionMax = account && !held.isZero() ? account.positionMaxLeverage?.[plan.short] : undefined;
    const total = held.plus(shares).times(q.mark);
    const first = tierAt(tiers, total), last = tierAt(tiers, held.times(q.mark).plus(worst));
    if (held.lt(0) || first < 0 || last < 0 || positionMax === null
        || (positionMax && multiple.gt(positionMax))
        || tiers.slice(first, last + 1).some(t => multiple.gt(t.leverage))) {
      errors.push('对冲腿风险档位或杠杆已变化');
    }
    if (account) {
      const required = requiredForMarketShort(q, refPrice, shares, held, multiple, tiers, plan.feeBps, plan.slippageBps);
      if (!required) errors.push('无法核实对冲腿保证金档位');
      else if (new D(account.available).lt(required)) errors.push('对冲腿可用保证金不足');
    }
  }
  return errors;
}

export interface HedgeLimitResult {
  limit: string | null;
  targetPrice: string | null;
  waitForSpread: boolean;
  error: string | null;
}

// 按 Gate 实际成交均价与最新空腿盘口重算对冲保护价，把首腿价格改善完整传递给对冲腿。
export function hedgeLimitForFill(q: Quote, plan: Plan, gateAvgPrice: string): HedgeLimitResult {
  if (q.venue !== plan.short || !q.rule || !q.bid || !q.ask) {
    return { limit: null, targetPrice: null, waitForSpread: false, error: '对冲盘口或规则缺失' };
  }
  const gate = new D(gateAvgPrice);
  if (!gate.isFinite() || !gate.gt(0)) {
    return { limit: null, targetPrice: null, waitForSpread: false, error: '首腿成交均价无效' };
  }
  const tick = q.rule.tick, ratio = spreadRatio(plan), slip = new D(plan.slippageBps).div(10000);
  if (plan.action === 'open') {
    const spreadFloor = ratio.gt(0) ? up(gate.times(ratio), tick) : new D(tick);
    const slipFloor = up(new D(q.bid).times(new D(1).minus(slip)), tick);
    const limit = D.max(spreadFloor, slipFloor);
    const waitForSpread = new D(q.bid).lt(spreadFloor);
    return {
      limit: limit.gt(0) ? limit.toFixed() : null,
      targetPrice: spreadFloor.toFixed(),
      waitForSpread,
      error: !waitForSpread && !limit.gt(0) ? '无法生成有效对冲限价' : null,
    };
  }
  const slipCeiling = down(new D(q.ask).times(slip.plus(1)), tick);
  const spreadCeiling = ratio.gt(0) ? down(gate.div(ratio), tick) : slipCeiling;
  const limit = D.min(spreadCeiling, slipCeiling);
  const waitForSpread = !spreadCeiling.gt(0) || new D(q.ask).gt(spreadCeiling);
  return {
    limit: limit.gt(0) ? limit.toFixed() : null,
    targetPrice: spreadCeiling.gt(0) ? spreadCeiling.toFixed() : null,
    waitForSpread,
    error: !waitForSpread && !limit.gt(0) ? '无法生成有效对冲限价' : null,
  };
}

export interface HedgeSlicePlan {
  waitForSpread: boolean;
  quoteTransient: boolean;
  belowMinOrder: boolean;
  limit: string | null;
  targetPrice: string | null;
  qty: string | null;
  availableDepth: string;
  minOrder: string | null;
  errors: string[];
}

// 计算双 FOK 残腿补对冲分片（防零头 FOK）：盘口足够时一次全补；深度仅覆盖部分且余量仍 >= minOrder 时分批补；
// 价差或深度暂不足时返回 waitForSpread，不触发停机；账户保证金/杠杆/风险档/起订量失败则立即报错。
export function planHedgeSlice(
  market: Market | Quote,
  plan: Plan,
  now: number,
  unhedgedQty: string,
  gateAvgPrice: string,
  account?: Account,
): HedgeSlicePlan {
  const q = 'short' in market ? market.short : market;
  const opening = plan.action === 'open';
  const fail = (errors: string[], extra: Partial<HedgeSlicePlan> = {}): HedgeSlicePlan => ({
    waitForSpread: false, quoteTransient: false, belowMinOrder: false,
    limit: null, targetPrice: null, qty: null, availableDepth: '0', minOrder: null,
    errors, ...extra,
  });
  if (q.venue !== plan.short) return fail(['对冲场所不匹配']);
  const qErrors = quoteErrors(q, now, opening);
  if (!q.rule || !q.mark || !q.bid || !q.ask || qErrors.length) {
    return fail(qErrors.length ? qErrors : ['对冲盘口或规则缺失'], { quoteTransient: true });
  }
  const hl = hedgeLimitForFill(q, plan, gateAvgPrice);
  if (hl.error) return fail([hl.error], { limit: hl.limit, targetPrice: hl.targetPrice });
  const unhedged = new D(unhedgedQty);
  if (!unhedged.isFinite() || !unhedged.gt(0) || !unhedged.mod(q.rule.step).isZero()) {
    return fail(['未对冲股数不符合空腿步长'], { limit: hl.limit, targetPrice: hl.targetPrice });
  }
  const refPrice = new D(hl.limit ?? hl.targetPrice ?? q.mark);
  const minOrder = up(minimum(q.rule, refPrice, opening), q.rule.step);
  if (unhedged.lt(minOrder)) {
    return fail(
      ['未对冲残腿 ' + unhedged.toFixed() + ' 股低于空腿最小委托量 ' + minOrder.toFixed() + ' 股，请使用一键平衡减仓处理'],
      { limit: hl.limit, targetPrice: hl.targetPrice, minOrder: minOrder.toFixed(), belowMinOrder: true },
    );
  }
  if (hl.waitForSpread || !hl.limit) {
    return {
      waitForSpread: true, quoteTransient: false, belowMinOrder: false,
      limit: hl.limit, targetPrice: hl.targetPrice, qty: null,
      availableDepth: '0', minOrder: minOrder.toFixed(), errors: [],
    };
  }
  const limitDec = new D(hl.limit);
  let depth = new D(0);
  for (const [price, shares] of (opening ? q.bids : q.asks)) {
    const p = new D(price);
    if (opening ? p.lt(limitDec) : p.gt(limitDec)) continue;
    depth = depth.plus(shares);
  }
  const maxSingle = D.min(unhedged, q.rule.maxLimit);
  let candidate = down(D.min(maxSingle, depth), q.rule.step);
  if (candidate.lt(minOrder)) {
    return {
      waitForSpread: true, quoteTransient: false, belowMinOrder: false,
      limit: hl.limit, targetPrice: hl.targetPrice, qty: null,
      availableDepth: depth.toFixed(), minOrder: minOrder.toFixed(), errors: [],
    };
  }
  if (candidate.lt(unhedged)) {
    const rem = unhedged.minus(candidate);
    if (rem.lt(minOrder)) {
      candidate = down(unhedged.minus(minOrder), q.rule.step);
      if (candidate.lt(minOrder)) {
        return {
          waitForSpread: true, quoteTransient: false, belowMinOrder: false,
          limit: hl.limit, targetPrice: hl.targetPrice, qty: null,
          availableDepth: depth.toFixed(), minOrder: minOrder.toFixed(), errors: [],
        };
      }
    }
  }
  const errors = checkHedge(q, plan, now, candidate.toFixed(), hl.limit, account);
  if (account) {
    if (opening && (account.openBlocked || !new D(account.leverage[plan.short]).eq(plan.shortLeverage))) {
      if (!errors.includes('空腿账户风险或杠杆已变化')) errors.push('空腿账户风险或杠杆已变化');
    }
    if (!opening && new D(account.positions[plan.short]).neg().lt(candidate)) {
      if (!errors.includes('对冲数量超出实际可平空仓')) errors.push('对冲数量超出实际可平空仓');
    }
  }
  if (errors.length) {
    return fail(errors, { limit: hl.limit, targetPrice: hl.targetPrice, availableDepth: depth.toFixed(), minOrder: minOrder.toFixed() });
  }
  return {
    waitForSpread: false, quoteTransient: false, belowMinOrder: false,
    limit: hl.limit, targetPrice: hl.targetPrice, qty: candidate.toFixed(),
    availableDepth: depth.toFixed(), minOrder: minOrder.toFixed(), errors: [],
  };
}

export interface BalancePricing {
  errors: string[];
  qty: string | null;
  limitPrice: string | null;
  worstPrice: string | null;
  estimatedNotional: string | null;
  requiredMargin: string | null;
}

export function priceBalance(
  q: Quote,
  opts: { strategy: BalanceStrategy; side: 'BUY' | 'SELL'; reduceOnly: boolean; qty: string; slippageBps: string; feeBps: string },
  now: number,
  account: Account,
): BalancePricing {
  const opening = !opts.reduceOnly;
  const errors = quoteErrors(q, now, opening);
  if (account.at > now || stale(account.at, now, 6000)) errors.push('账户现场已过期');
  if (account.openOrders.length) errors.push('KORU 仍有挂单，请先核对');
  const empty = (): BalancePricing => ({
    errors, qty: null, limitPrice: null, worstPrice: null, estimatedNotional: null, requiredMargin: opening ? null : '0',
  });
  if (!q.rule || !q.mark || !q.bid || !q.ask || errors.length) return empty();
  const rawQty = new D(opts.qty);
  if (!rawQty.isFinite() || !rawQty.gt(0) || !rawQty.mod(q.rule.step).isZero()) {
    errors.push('残腿股数不符合合约步长');
    return empty();
  }
  const buying = opts.side === 'BUY';
  const slip = new D(opts.slippageBps).div(10000);
  const slipLimit = buying
    ? down(new D(q.ask).times(slip.plus(1)), q.rule.tick)
    : up(new D(q.bid).times(new D(1).minus(slip)), q.rule.tick);
  if (!slipLimit.gt(0)) {
    errors.push('无法按当前滑点生成有效限价');
    return empty();
  }
  const minPrice = buying ? D.min(slipLimit, new D(q.ask)) : slipLimit;
  const minOrder = up(minimum(q.rule, minPrice, opening), q.rule.step);
  let qty = rawQty;
  if (rawQty.gt(q.rule.maxLimit)) {
    qty = down(new D(q.rule.maxLimit), q.rule.step);
    const rem = rawQty.minus(qty);
    if (rem.gt(0) && rem.lt(minOrder)) qty = down(rawQty.minus(minOrder), q.rule.step);
  }
  if (qty.lt(minOrder)) {
    errors.push(opening
      ? '补齐股数低于最小委托量 ' + minOrder.toFixed() + ' 股（含最低名义额），请改用只减平仓模式'
      : '残腿股数低于合约最小委托量 ' + minOrder.toFixed() + ' 股');
    return empty();
  }
  const depth = fill(buying ? q.asks : q.bids, qty);
  if (!depth) {
    errors.push('目标方向盘口深度不足以覆盖平衡股数');
    return empty();
  }
  const worst = buying ? up(depth.last, q.rule.tick) : down(depth.last, q.rule.tick);
  if (buying ? worst.gt(slipLimit) : worst.lt(slipLimit)) {
    errors.push('单腿滑点上限内的深度不足，可适当调高滑点后重试');
    return empty();
  }
  let requiredMargin: string | null = '0';
  if (!isLegacyVenue(q.venue)) {
    errors.push(q.venue + ' 请使用通用调仓而非 legacy 一键平衡');
    return empty();
  }
  const venue: LegacyVenue = q.venue;
  if (opts.reduceOnly) {
    const held = venue === 'GATE' ? new D(account.positions.GATE) : new D(account.positions[venue]).neg();
    if (held.lt(qty)) errors.push('实际可平仓位不足');
  } else {
    if (account.openBlocked) errors.push(account.openBlocked);
    const held = riskHeld(account, legacyKoruSymbol(venue), venue === 'GATE' ? new D(account.positions.GATE) : new D(account.positions[venue]).neg());
    const multiple = new D(account.leverage[venue]);
    const tiers = account.risks[venue] ?? q.rule.tiers;
    const positionMax = !held.isZero() ? account.positionMaxLeverage?.[venue] : undefined;
    const worstNotional = qty.times(D.max(q.mark, buying ? q.ask : q.bid, slipLimit));
    if (q.capacity !== null && worstNotional.gt(q.capacity)) errors.push(venue + ' 剩余开仓容量不足');
    const first = tierAt(tiers, held.plus(qty).times(q.mark));
    const last = tierAt(tiers, held.times(q.mark).plus(worstNotional));
    if (held.lt(0) || first < 0 || last < 0 || positionMax === null
      || (positionMax && multiple.gt(positionMax))
      || tiers.slice(first, last + 1).some(t => multiple.gt(t.leverage))) {
      errors.push(venue + ' 杠杆或委托名义额超出风险档位上限');
    }
    const required = requiredForLeg(q, slipLimit, qty, held, multiple, tiers, opts.feeBps);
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
