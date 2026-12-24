// 执行计划只接收已确认的总量。分批按累计进度取整，尾批吸收步长误差。
import { add, cmp, fromUnits, isMultiple, isZero, min, mul, sub, units } from '../../decimal.ts';
import { executionRule, hasMarketRule, commonCoarserStep, computeTieredMargin, divFloorToStep, findLegQuote, getTiersFor, minimumPrice, numberToDecimal, positionRestriction, referencePriceOfLeg, validateOrderAgainstSpec } from './pricing.ts';
import { ALL_SYMBOLS, KORU_SYMBOL, type BitgetKoruLegQuote, type BitgetKoruMarketView, type BitgetKoruPreviewLeg, type BitgetKoruSymbol, type BitgetKoruVenue } from './types.ts';

type Leg = BitgetKoruPreviewLeg;
type Market = Pick<BitgetKoruMarketView, 'legs'>;

export { openingBudgetPrice, orderPrice } from './pricing.ts';

// 逐档预计成交额用于预览，最贵可扫档用于确认每笔都在所预留的单价以内。
export function depthBudget(q: BitgetKoruLegQuote | null, side: Leg['side'], qty: string, anchor: string, slip: number) {
  const depth = (side === 'buy' ? q?.asks : q?.bids) ?? [];
  const bound = side === 'buy'
    ? Math.min(Number(q?.bestAsk), Number(anchor)) * (1 + slip / 10_000)
    : Math.max(Number(q?.bestBid), Number(anchor)) * (1 - slip / 10_000);
  let left = qty, amount = '0', price = anchor;
  for (const level of depth) {
    if (side === 'buy' ? Number(level.price) > bound : Number(level.price) < bound) break;
    const take = min(left, level.size);
    if (isZero(take)) continue;
    if (cmp(level.price, price) > 0) price = level.price;
    amount = add(amount, mul(take, level.price));
    left = sub(left, take);
    if (isZero(left)) break;
  }
  // 总计划可大于单次深度，未覆盖的部分按保守价估算。实际每笔必须有足量深度。
  return { price, amount: add(amount, mul(left, price)), complete: isZero(left) };
}

export function budgetOf(leg: Leg): string {
  return leg.budgetPrice ?? leg.limitPrice;
}

export function proportionalShares(total: string, done: string, goal: string, step: string): string {
  const count = units(total) * units(done) / units(goal) / units(step);
  return fromUnits(count * units(step));
}

export function legRule(market: Market, leg: Leg) {
  const spec = findLegQuote(market, leg.venue, leg.symbol)?.spec ?? null;
  if (!spec || (leg.orderType === 'market' && !hasMarketRule(spec))) {
    throw new Error(`${leg.venue}:${leg.symbol} 缺少${leg.orderType === 'market' ? '市价' : ''}合约规格`);
  }
  return executionRule(spec, leg.orderType);
}

export function sharedStep(market: Market, legs: readonly Leg[]): string {
  return legs.map(l => {
    const step = legRule(market, l).quantityStep;
    if (!step) throw new Error(`缺少 ${l.venue}:${l.symbol} 步长`);
    return step;
  }).reduce(commonCoarserStep);
}

export function planSlices(legs: readonly Leg[], sliceUsd: number, market: Market): Leg[][] {
  if (!legs.length) return [];
  const koru = legs.filter(l => l.symbol === KORU_SYMBOL);
  // KORU 以 Bitget 及市价腿中较高的预留价为准。仅对手所或仅护盾时也要切分。
  const basis = koru.length ? koru : legs;
  const base = basis.filter(l => l.venue === 'bitget');
  const refs = base.length ? base : basis;
  const budget = numberToDecimal(sliceUsd);
  const amount = add(...refs.map(l => mul(l.shares, budgetOf(l))));
  if (isZero(budget)) throw new Error('单批名义额须为正数');
  let count = Math.max(1, Number((units(amount) + units(budget) - 1n) / units(budget)));
  if (koru.length && refs.length === 1) {
    const step = sharedStep(market, koru);
    const unit = koru.filter(l => l.venue === 'bitget' || l.orderType === 'market')
      .reduce((px, l) => cmp(budgetOf(l), px) > 0 ? budgetOf(l) : px, budgetOf(refs[0]));
    const cap = divFloorToStep(budget, unit, step);
    if (isZero(cap)) throw new Error('单批金额不足以容纳共同最小步长');
    count = Number((units(refs[0].shares) + units(cap) - 1n) / units(cap));
  }
  if (legs.some(l => l.orderType === 'market')) {
    for (const leg of legs) {
      const step = sharedStep(market, legs.filter(l => l.symbol === leg.symbol));
      const max = units(legRule(market, leg).maxQuantity) / units(step) * units(step);
      if (max <= 0n) throw new Error(`${leg.symbol} 最大下单量不足一个共同步长`);
      count = Math.max(count, Number((units(leg.shares) + max - 1n) / max));
    }
  }
  if (count * legs.length > 0xffff) throw new Error('批次数超出委托编号范围，请提高单批金额');
  const batches: Leg[][] = Array.from({ length: count }, () => []);
  for (const symbol of ALL_SYMBOLS) {
    const group = legs.filter(l => l.symbol === symbol);
    if (!group.length) continue;
    const bg = group.filter(l => l.venue === 'bitget');
    const ct = group.filter(l => l.venue !== 'bitget');
    const total = (ls: Leg[]) => add(...ls.map(l => l.shares));
    const paired = bg.length && ct.length && cmp(total(bg), total(ct)) === 0;
    for (const side of [bg, ct]) {
      if (!side.length) continue;
      const step = sharedStep(market, paired ? group : side);
      const goal = total(side);
      if (!isMultiple(goal, step)) throw new Error(`${symbol} 总量不符合共同步长，请先核对残腿`);
      let allocated = '0';
      let cursor = 0;
      let used = '0';
      for (let i = 0; i < count; i++) {
        const end = proportionalShares(goal, String(i + 1), String(count), step);
        let left = sub(end, allocated);
        if (isZero(left) && paired && !group[0].reduceOnly) throw new Error(`${symbol} 单批股数不足，请提高单批金额`);
        while (!isZero(left)) {
          const leg = side[cursor];
          const shares = min(left, sub(leg.shares, used));
          const spec = legRule(market, leg);
          const q = findLegQuote(market, leg.venue, leg.symbol);
          const err = validateOrderAgainstSpec(shares, minimumPrice(q, leg.orderType, leg.limitPrice), spec);
          if (err || !spec || !isMultiple(shares, spec.quantityStep)) throw new Error(err ?? `${symbol} 分批数量未对齐步长`);
          const price = Number(budgetOf(leg));
          const scale = Number(shares) / Number(leg.shares);
          batches[i].push({ ...leg, shares, notionalUsd: Number(shares) * price, estimatedFeeUsd: leg.estimatedFeeUsd * scale });
          left = sub(left, shares);
          used = add(used, shares);
          if (cmp(used, leg.shares) === 0) { cursor++; used = '0'; }
        }
        allocated = end;
      }
    }
  }
  for (const batch of batches) {
    const cost = add(...batch.filter(l => refs.some(r => r.accountId === l.accountId && r.symbol === l.symbol))
      .map(l => mul(l.shares, budgetOf(l))));
    if (cmp(cost, budget) > 0) throw new Error('按共同步长拆分后单批金额超限，请调整单批金额');
  }
  return batches;
}

export function checkSendQuote(leg: Leg, qty: string, price: string, q: BitgetKoruLegQuote | null, now: number, maxAge: number, maxSpread: number, maxSlip: number, passive = false): void {
  if (!q || q.error || !q.spec || q.effectiveBookAt === null || q.effectiveBookAt > now || now - q.effectiveBookAt > maxAge) {
    throw new Error(`${leg.venue}:${leg.symbol} 下单前盘口缺失或过期`);
  }
  const spec = legRule({ legs: [q] }, leg);
  const restriction = positionRestriction(spec, leg.side);
  if (!leg.reduceOnly && restriction) throw new Error(restriction);
  const err = validateOrderAgainstSpec(qty, minimumPrice(q, leg.orderType, price), spec);
  if (err || !isMultiple(qty, spec.quantityStep) || !isMultiple(price, q.spec.tickSize)) throw new Error(err ?? '委托步长或价格档位已变化');
  if (!leg.reduceOnly && (q.spreadBps ?? Infinity) > maxSpread) throw new Error('盘口价差已超限');
  if (Math.abs(Number(price) / Number(leg.limitPrice) - 1) * 10_000 > maxSlip + 1e-8) throw new Error('当前价格偏离预览超过滑点上限');
  if (leg.orderType === 'market') {
    const sweep = depthBudget(q, leg.side, qty, leg.limitPrice, maxSlip);
    if (!sweep.complete) throw new Error(`${leg.venue}:${leg.symbol} 滑点范围内深度不足`);
    if (!leg.reduceOnly && cmp(sweep.price, budgetOf(leg)) > 0) {
      throw new Error(`${leg.venue}:${leg.symbol} 市价深度成本超过确认的 L205 预留，请重新预览`);
    }
    return;
  }
  if (passive && leg.orderType === 'post_only') {
    if (!leg.reduceOnly && cmp(price, budgetOf(leg)) > 0) throw new Error('挂单报价超过确认的 L205 预留，请重新预览');
    if (!q.bestAsk || !q.bestBid || q.spreadBps == null || cmp(q.bestAsk, q.bestBid) <= 0) throw new Error('挂单盘口无效');
    return;
  }
  const depth = leg.side === 'buy' ? q.asks : q.bids;
  const available = depth.filter(level => leg.side === 'buy'
    ? Number(level.price) <= Number(q.bestAsk) * (1 + maxSlip / 10_000)
    : Number(level.price) >= Number(q.bestBid) * (1 - maxSlip / 10_000));
  if (cmp(add(...available.map(l => l.size)), qty) < 0) throw new Error(`${leg.venue}:${leg.symbol} 滑点范围内深度不足`);
}

// 每一户单独计算全档 IM/MM 变化，不能借用池中其他账户的可用额。
export function marginDelta(market: Market, venue: BitgetKoruVenue, existing: Record<BitgetKoruSymbol, string>, legs: readonly Leg[], utaLeverage?: Record<string, number>) {
  let im = 0;
  let mm = 0;
  const notional: Partial<Record<BitgetKoruSymbol, number>> = {};
  const shares: Partial<Record<BitgetKoruSymbol, number>> = {};
  for (const sym of ALL_SYMBOLS) {
    const additions = legs.filter(l => l.symbol === sym && !l.reduceOnly);
    const qty = Number(existing[sym]);
    if (!qty && !additions.length) continue;
    const px = referencePriceOfLeg(findLegQuote(market, venue, sym));
    if (px === null) throw new Error(`${venue}:${sym} 缺少风险参考价`);
    let tiers = getTiersFor(market, venue, sym).tiers;
    if (utaLeverage && additions.length) {
      const leverage = utaLeverage[sym];
      if (!leverage || !findLegQuote(market, venue, sym)?.utaTiers) throw new Error(`Bitget ${sym} 统一账户杠杆或分档未核实，禁止增仓`);
      tiers = tiers.map(t => ({ ...t, imr: Math.max(t.imr, 1 / leverage) }));
    }
    const before = computeTieredMargin(qty * px, qty, tiers);
    const projectedQty = qty + additions.reduce((n, l) => n + Number(l.shares), 0);
    const projected = qty * px + additions.reduce((n, l) => n + Number(l.shares) * Math.max(px, Number(budgetOf(l))), 0);
    if (utaLeverage && additions.length && projected > (tiers.at(-1)?.maxNotionalUsd ?? 0)) throw new Error(`Bitget ${sym} 超出统一账户已核实档位`);
    const after = computeTieredMargin(projected, projectedQty, tiers);
    im += Math.max(0, after.imUsd - before.imUsd);
    mm += Math.max(0, after.mmUsd - before.mmUsd);
    notional[sym] = projected;
    shares[sym] = projectedQty;
  }
  return { im, mm, notional, shares };
}
