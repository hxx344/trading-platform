import Decimal from '../vendor/decimal.mjs';
import type { PairConfig } from './types.ts';
import type { BookSpec, Quote } from './market.ts';
import { decimal, requireData, unique, type Row } from './public-adapter.ts';

const D = Decimal.clone({ precision: 96 });

// 盘口可以在交易限额缺失时单独使用。限价单使用 LOT_SIZE，不读 MARKET_LOT_SIZE。
export function asterLimits(item: Row, lot: Row, price: Row) {
  try {
    requireData((item.marginModeRestriction === undefined || item.marginModeRestriction === 'NORMAL') &&
      Array.isArray(item.orderTypes) && item.orderTypes.includes('LIMIT') &&
      Array.isArray(item.timeInForce) && item.timeInForce.includes('GTX') && item.timeInForce.includes('IOC'));
    const band = unique(item.filters, f => f.filterType === 'PERCENT_PRICE');
    const minQuote = decimal(unique(item.filters, f => f.filterType === 'MIN_NOTIONAL').notional);
    const maxQty = decimal(lot.maxQty), minQty = decimal(lot.minQty);
    const minPrice = decimal(price.minPrice), maxPrice = decimal(price.maxPrice);
    const up = decimal(band.multiplierUp), down = decimal(band.multiplierDown);
    requireData(new D(minPrice).lte(maxPrice) && new D(minPrice).mod(decimal(price.tickSize)).isZero() &&
      new D(minQty).lte(maxQty) && new D(minQty).mod(decimal(lot.stepSize)).isZero() &&
      new D(up).gte(1) && new D(down).lte(1));
    return { minQty, maxQty, minPrice, maxPrice, minQuote, up, down };
  } catch { return undefined; }
}

export function asterRule(info: Row, spec?: BookSpec) {
  const limits = spec?.aster;
  requireData(limits && spec.native && info.symbol === 'ASTER_FUTURE_' + spec.native.slice(0, -4) + '_USDT'
    && spec.native.endsWith('USDT') && spec.value === '1' && info.tag === ''
    && (info.contract_size === null || decimal(info.contract_size) === '1')
    && (info.support_cross === 'true' || info.support_cross === true || info.support_cross === 'false' || info.support_cross === false)
    && spec.step === decimal(info.lot_size) && spec.tick === decimal(info.tick_size) && limits.minQty === decimal(info.min_size));
  const maxLimit = D.min(decimal(info.max_limit_size), limits.maxQty).divToInt(spec.step).mul(spec.step);
  const minNotional = D.max(limits.minQuote, decimal(info.min_notional, 'nonnegative'));
  requireData(maxLimit.gte(limits.minQty) && maxLimit.mul(limits.maxPrice).gte(minNotional));
  return { maxLimit: maxLimit.toFixed(), maxMarket: '0', minNotional: minNotional.toFixed(), supportRpi: false };
}

export function validAsterQuote(q: Quote) {
  const spec = q.bookSpec;
  return q.venue === 'ASTER' && q.quoteCoin === 'USDT' && !!q.rule && !!spec?.aster &&
    !!spec.native?.endsWith('USDT') && q.symbol === 'ASTER_FUTURE_' + spec.native.slice(0, -4) + '_USDT' &&
    spec.value === '1' && q.rule.tick === spec.tick && q.rule.step === spec.step && q.rule.min === spec.aster.minQty;
}

export const hasAsterLeg = (pair: PairConfig) => pair.legA.venue === 'ASTER' || pair.legB.venue === 'ASTER';

export function currentAsterQuote(q: Quote | null | undefined, symbol: string, now: number): q is Quote {
  const fresh = (at: number) => at > 0 && at <= now + 1000 && now - at < 30_000;
  return !!q && q.symbol === symbol && !q.halted && validAsterQuote(q) && fresh(q.ruleAt)
    && !!q.bookSpec && fresh(q.bookSpec.at) && (q.bookSpec.validAfter ?? 0) < now;
}

export function asterOrderIssue(q: Quote, qty: string, price: string, reduceOnly: boolean, side?: 'BUY' | 'SELL') {
  const limits = q.bookSpec?.aster, rule = q.rule;
  if (!validAsterQuote(q) || !limits || !rule || !q.mark || !side) return 'Aster 交易规格不可用';
  const px = new D(price), size = new D(qty), mark = new D(q.mark);
  if (px.lt(limits.minPrice) || px.gt(limits.maxPrice) || !px.mod(rule.tick).isZero() ||
      size.lt(rule.min) || size.gt(D.min(rule.maxLimit, limits.maxQty)) || !size.mod(rule.step).isZero()) {
    return 'Aster 限价或数量超出合约规格';
  }
  if (!mark.gt(0) || (side === 'BUY' ? px.gt(mark.mul(limits.up)) : px.lt(mark.mul(limits.down)))) {
    return 'Aster 委托价超出标记价保护范围';
  }
  if (!reduceOnly && px.mul(size).lt(D.max(rule.minNotional ?? 0, limits.minQuote))) return 'Aster 低于开仓最低名义额';
}
