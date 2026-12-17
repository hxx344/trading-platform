// 仅做十进制计算，页面和执行进程共用。委托保护与数量判断都不依赖格式化后的展示值。
import Decimal from '../vendor/decimal.mjs';
import type { Book, Market, Quote, Rule, Tier } from './market.ts';
import type { Account, Plan, Venue } from './types.ts';

export interface Trade {
  gateVwap: string; shortVwap: string; spreadBps: string; gross: string; fee: string;
}
export interface Margin {
  notional: string; tier: number; maxLeverage: string; leverage: string;
  orderIM: string | null; positionIM: string; positionMM: string;
}
export interface Pricing {
  errors: string[]; waitForSpread: boolean; expiresAt: number;
  next: string; batches: number | null; step: string | null;
  gateLimit: string | null; shortLimit: string | null; worstBps: string | null;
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
function quoteErrors(q: Quote, now: number, opening: boolean): string[] {
  const issues: string[] = [];
  if (q.error) issues.push(q.error);
  if (!q.bid || !q.ask || stale(q.at, now, 6000)) issues.push('盘口缺失或过期');
  if (!q.rule || stale(q.ruleAt, now, 30_000)) issues.push('规则缺失或过期');
  if (!q.mark || stale(q.markAt, now, 12_000)) issues.push('标记价缺失或过期');
  if (opening && (q.capacityError || stale(q.capacityAt, now, 6000))) issues.push(q.capacityError ?? '开仓容量过期');
  return issues.map(s => q.venue + ' ' + s);
}
function expires(q: Quote, opening: boolean): number {
  return Math.min(q.at + 6000, q.ruleAt + 30_000, q.markAt + 12_000, opening ? q.capacityAt + 6000 : Infinity);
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
function trade(gate: Fill | null, short: Fill | null, opening: boolean, qty: Decimal, feeBps: string): Trade | null {
  if (!gate || !short) return null;
  const [sell, buy] = opening ? [short.value, gate.value] : [gate.value, short.value];
  return {
    gateVwap: gate.value.div(qty).toFixed(12), shortVwap: short.value.div(qty).toFixed(12),
    spreadBps: bps(sell, buy), gross: sell.minus(buy).toFixed(),
    fee: sell.plus(buy).times(feeBps).div(10000).toFixed(),
  };
}

// 只读对照沿用整批逐档取价与费用公式。只接受已确定的本批量，不推算批次或限价。
export function compareDepth(gate: Book | null, rpi: Book | null, hedge: Book | null, next: string, feeBps: string) {
  const qty = new D(next);
  function depth(book: Book | null) {
    if (!book) return null;
    const buy = qty.gt(0) ? fill(book.asks, qty) : null;
    const sell = qty.gt(0) ? fill(book.bids, qty) : null;
    const ask = new D(book.asks[0][0]), bid = new D(book.bids[0][0]);
    return {
      buy, sell, buyVwap: buy?.value.div(qty).toFixed(12), sellVwap: sell?.value.div(qty).toFixed(12),
      width: ask.minus(bid).times(20000).div(ask.plus(bid)).toFixed(8),
    };
  }
  const ordinary = depth(gate), reference = depth(rpi), short = depth(hedge);
  function pair(book: Book | null, long: ReturnType<typeof depth>) {
    const skew = !!book && !!hedge && Math.abs(book.at - hedge.at) > 2000;
    if (!long || !short || skew) return { skew, open: null, close: null };
    return {
      skew, open: trade(long.buy, short.sell, true, qty, feeBps),
      close: trade(long.sell, short.buy, false, qty, feeBps),
    };
  }
  const regular = pair(gate, ordinary);
  const { open, close } = regular;
  const fee = open && close ? new D(open.fee).plus(close.fee) : null;
  return {
    ordinary, reference, short, regular, inclusive: pair(rpi, reference),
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
  if (next.gt(D.min(gate.maxLimit, short.maxLimit))) result.errors.push('单笔超过限价单上限，请调低每批股数');
  result.next = next.toFixed();
  return next;
}

// FOK 两腿必须各自覆盖整批。用最后一档而非均价验证最坏成交，再把价差余量分给两腿。
function limits(result: Pricing, plan: Plan, buy: Fill, sell: Fill, buyTick: string, sellTick: string,
  maxBuy: Decimal, minSell: Decimal): boolean {
  const requiredBuy = up(buy.last, buyTick), requiredSell = down(sell.last, sellTick);
  if (requiredBuy.gt(maxBuy) || requiredSell.lt(minSell)) {
    result.errors.push('单腿滑点上限内的深度不足');
    return false;
  }
  const ratio = new D(1).plus(new D(plan.spreadBps).div(10000));
  const slack = requiredSell.minus(requiredBuy.times(ratio));
  let buyer = maxBuy, seller = minSell;
  if (slack.lt(0)) {
    buyer = requiredBuy;
    seller = requiredSell;
  } else if (seller.lt(buyer.times(ratio))) {
    seller = D.max(minSell, up(requiredSell.minus(slack.div(2)), sellTick));
    buyer = D.min(maxBuy, down(seller.div(ratio), buyTick));
  }
  const [longLimit, shortLimit] = plan.action === 'open' ? [buyer, seller] : [seller, buyer];
  result.gateLimit = longLimit.toFixed();
  result.shortLimit = shortLimit.toFixed();
  result.worstBps = bps(seller, buyer);
  return seller.lt(buyer.times(ratio));
}

function tierAt(tiers: Tier[], notional: Decimal): number {
  return tiers.findIndex(t => notional.gte(t.min) && notional.lte(t.max));
}
const orderIM = (value: Decimal, leverage: Decimal) => value.div(leverage).plus(value.times(reserve).times(2));
const positionIM = (value: Decimal, leverage: Decimal) => value.div(leverage).plus(value.times(reserve));
const positionMM = (value: Decimal, tier: Tier) =>
  value.times(tier.maintenance).minus(tier.deduction).plus(value.times(reserve));

export function leverageCheck(market: Market | Quote, account: Account, venue: Venue, target: string, now: number): {
  error: string | null; maxLeverage: string | null; additionalIM: string | null;
} {
  const deny = (error: string, maxLeverage: string | null = null) => ({ error, maxLeverage, additionalIM: null });
  const quote = 'short' in market ? (venue === 'GATE' ? market.gate : market.short) : market;
  if (quote.venue !== venue) return deny('请先切换到目标合约对应的空腿行情');
  if (account.at > now || stale(account.at, now, 6000)) return deny('账户现场已过期，请重新核对');
  if (!quote.rule || stale(quote.ruleAt, now, 30_000)) return deny('合约规则或风险档位缺失或过期');
  const shares = new D(account.positions[venue]).abs();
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

function margin(q: Quote, limit: string | null, plan: Plan, account: Account | null,
  remaining: Decimal, errors: string[]): Margin | null {
  if (!q.rule || !q.mark) return null;
  const opening = plan.action === 'open';
  const shares = new D(plan.qty), value = shares.times(q.mark);
  const tiers = account?.risks[q.venue] ?? q.rule.tiers;
  const index = tierAt(tiers, value);
  if (index === -1) {
    if (opening) errors.push(q.venue + ' 总仓位超出风险档位');
    return null;
  }
  const tier = tiers[index];
  const leverage = account ? account.leverage[q.venue] : q.venue === 'GATE' ? plan.gateLeverage : plan.shortLeverage;
  const multiple = new D(leverage);
  if (!multiple.isInteger() || multiple.lt(1)) {
    if (opening) errors.push(q.venue + ' 杠杆无效');
    return null;
  }
  if (opening) {
    // 空单实际成交可能优于保护价。容量与跨档检查同时考虑顶档与标记价格。
    const worst = D.max(q.mark, limit ?? '0', q.venue === 'GATE' ? '0' : q.bid ?? '0');
    const maxIndex = tierAt(tiers, value.plus(remaining.times(worst.minus(q.mark))));
    if (maxIndex < 0 || tiers.slice(index, maxIndex + 1).some(t => multiple.gt(t.leverage))) {
      errors.push(q.venue + ' 杠杆或委托名义额超出计划总仓位风险档位');
    }
    if (q.capacity !== null && remaining.times(worst).gt(q.capacity)) errors.push(q.venue + ' 剩余开仓容量不足');
  }
  const orderValue = limit && shares.times(limit);
  return {
    notional: value.toFixed(), tier: index + 1, maxLeverage: tier.leverage, leverage,
    orderIM: !opening ? '0' : orderValue ? orderIM(orderValue, multiple).toFixed() : null,
    positionIM: positionIM(value, multiple).toFixed(),
    positionMM: positionMM(value, tier).toFixed(),
  };
}

function checkMargin(result: Pricing, market: Market, plan: Plan, account: Account | null, remaining: Decimal) {
  const gate = result.gate = margin(market.gate, result.gateLimit, plan, account, remaining, result.errors);
  const short = result.short = margin(market.short, result.shortLimit, plan, account, remaining, result.errors);
  if (!gate || !short) return;
  result.positionIM = new D(gate.positionIM).plus(short.positionIM).toFixed();
  result.positionMM = new D(gate.positionMM).plus(short.positionMM).toFixed();
  if (gate.orderIM === null || short.orderIM === null) return;
  result.orderIM = new D(gate.orderIM).plus(short.orderIM).toFixed();
  if (plan.action === 'close') return;
  const held = new D(plan.qty).minus(remaining);
  const needed = (q: Quote, limit: string, leg: Margin) =>
    requiredForLeg(q, new D(limit), remaining, held, new D(leg.leverage), account?.risks[q.venue] ?? q.rule!.tiers, plan.feeBps);
  const longNeed = needed(market.gate, result.gateLimit!, gate), shortNeed = needed(market.short, result.shortLimit!, short);
  if (!longNeed || !shortNeed) {
    result.errors.push('无法核实已有仓位或计划仓位的保证金档位');
    return;
  }
  const budget = new D(account ? account.available : plan.capital);
  const required = longNeed.plus(shortNeed);
  result.requiredMargin = required.toFixed();
  if (budget.lt(required)) result.errors.push('可用保证金不足（含剩余计划和最坏成交浮亏）');
}

const baseSegments = new WeakMap<PricingBase, { venueMismatch: boolean; post: string[] }>();

export function computePricing(market: Market, plan: Plan, account: Account | null, done = '0'): PricingBase {
  const { gate, short } = market;
  const opening = plan.action === 'open';
  const post: string[] = [];
  const result: Pricing = {
    errors: post, waitForSpread: false, expiresAt: Math.min(expires(gate, opening), expires(short, opening), account ? account.at + 6000 : Infinity),
    next: '0', batches: null, step: null, gateLimit: null, shortLimit: null, worstBps: null, open: null, close: null,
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
  if (account) {
    if (account.openOrders.length) post.push('仍有未完成委托');
    const long = new D(account.positions.GATE), hedge = new D(account.positions[plan.short]).neg();
    if (opening) {
      if (account.openBlocked) post.push(account.openBlocked);
      if (!long.eq(done) || !hedge.eq(done)) post.push('实际持仓与本次建仓进度不一致');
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
  const qty = batchSize(result, plan, remaining, gate.rule, short.rule, new D(gate.ask), minSell);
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
  if (!buyer || !seller) post.push('所选方向盘口深度不足以覆盖整批');
  else below = limits(result, plan, buyer, seller, buy.rule!.tick, sell.rule!.tick, maxBuy, minSell);
  checkMargin(result, market, plan, account, remaining);
  return finish(below);
}

export function evaluatePricing(base: PricingBase, market: Market, account: Account | null, now: number): Pricing {
  const { gate, short } = market;
  const errors = [...quoteErrors(gate, now, base.opening), ...quoteErrors(short, now, base.opening)];
  const seg = baseSegments.get(base);
  if (seg) {
    if (seg.venueMismatch) errors.push('行情与委托组合不一致');
    if (Math.abs(gate.at - short.at) > 2000) errors.push('两腿盘口时间差超过 2 秒');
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
  let waitForSpread = false;
  if (base.belowSpread) {
    waitForSpread = errors.length === 0;
    errors.push('最坏成交价差低于最低价差');
  }
  return { ...base.pricing, errors, waitForSpread };
}

export function pricePlan(market: Market, plan: Plan, now: number, account: Account | null, done = '0'): Pricing {
  return evaluatePricing(computePricing(market, plan, account, done), market, account, now);
}

// 首腿已全成时，不重新分配两腿价差余量，也不因 Gate 盘口变化重新定价。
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
  if (opening) {
    const worst = shares.times(D.max(q.mark, q.bid, limit));
    if (q.capacity !== null && worst.gt(q.capacity)) errors.push('对冲腿开仓容量不足');
    // 只计算已持有空仓 + 本次首腿实际成交量，未来批次不能阻止当前批次减险。
    const held = account ? new D(account.positions[plan.short]).neg() : new D(0);
    const multiple = new D(account ? account.leverage[plan.short] : plan.shortLeverage);
    const tiers = account?.risks[plan.short] ?? q.rule.tiers;
    const total = held.plus(shares).times(q.mark);
    const first = tierAt(tiers, total), last = tierAt(tiers, held.times(q.mark).plus(worst));
    if (held.lt(0) || first < 0 || last < 0 || tiers.slice(first, last + 1).some(t => multiple.gt(t.leverage))) {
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
