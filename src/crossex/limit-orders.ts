// Gate CrossEx 的 Hyperliquid 主盘、Lighter 和 Aster 只走受保护的限价单。
import Decimal from '../vendor/decimal.mjs';
import type { BookSpec, Quote } from './market.ts';
import { decimal, requireData, row, unique, type Row } from './public-adapter.ts';
import { lighterOrderIssue } from './lighter-rules.ts';
import { asterOrderIssue } from './aster-rules.ts';

const D = Decimal.clone({ precision: 96 });
// 主盘最低杠杆档的限价单上限为 10 × 500,000。各档统一取此保守上限，不按账户杠杆放大。
export const HL_MAX_NOTIONAL = '5000000';

export function hyperliquidRule(info: Row, spec: BookSpec | undefined, meta: unknown) {
  requireData(info.tag === '' && spec?.native && !spec.native.includes(':')
    && info.symbol === 'HYPERLIQUID_FUTURE_' + spec.native + '_USDC' && spec.value === '1');
  const asset = unique(row(meta).universe, x => x.name === spec.native);
  requireData((asset.isDelisted === undefined || asset.isDelisted === false)
    && /^[0-6]$/.test(decimal(asset.szDecimals, 'nonnegative')));
  const places = Number(asset.szDecimals);
  const step = new D(decimal(info.lot_size)), tick = new D(decimal(info.tick_size));
  const min = new D(decimal(info.min_size));
  requireData(step.eq(new D(10).pow(-places)) && min.mod(step).isZero()
    && tick.gte(new D(10).pow(places - 6)) && tick.lte(1) && tick.sd() === 1 && tick.eq(new D(10).pow(tick.e))
    && spec.step === step.toFixed() && spec.tick === tick.toFixed());
  requireData(info.contract_size === null || decimal(info.contract_size) === '1');
  const cross = info.support_cross === 'true' || info.support_cross === true;
  requireData(cross || info.support_cross === 'false' || info.support_cross === false);
  requireData(!cross || (asset.onlyIsolated === undefined || asset.onlyIsolated === false));
  // 最低正价对应的数量仅作绝对上界。每一笔仍按实际委托价核验金额，不能把金额改作数量。
  const ceiling = new D(HL_MAX_NOTIONAL).divToInt(tick.mul(step)).mul(step);
  const maxLimit = info.max_limit_size === null ? ceiling
    : D.min(ceiling, new D(decimal(info.max_limit_size)).divToInt(step).mul(step));
  const minNotional = D.max(10, info.min_notional === null ? 0 : decimal(info.min_notional, 'nonnegative'));
  requireData(maxLimit.gte(min) && minNotional.lte(HL_MAX_NOTIONAL));
  return { maxLimit: maxLimit.toFixed(), maxMarket: '0', minNotional: minNotional.toFixed(), supportRpi: false,
    hlMaxNotional: HL_MAX_NOTIONAL };
}

export function mainHyperliquidQuote(q: Quote) {
  const spec = q.bookSpec;
  return q.venue === 'HYPERLIQUID' && q.rule?.hlMaxNotional === HL_MAX_NOTIONAL &&
    !!spec?.native && !spec.native.includes(':') && spec.value === '1' &&
    q.symbol === 'HYPERLIQUID_FUTURE_' + spec.native + '_USDC' && q.quoteCoin === 'USDC' &&
    q.rule.step === spec.step && q.rule.tick === spec.tick;
}

// 在 Gate tick 内继续向保护带内取整。整数不受五位有效数限制。
export function inwardPrice(q: Quote, px: Decimal, buy: boolean): Decimal {
  if (q.venue !== 'HYPERLIQUID' || px.isInteger() || px.sd() <= 5) return px;
  return px.e >= 4 ? (buy ? px.floor() : px.ceil()) : px.toSignificantDigits(5, buy ? D.ROUND_FLOOR : D.ROUND_CEIL);
}

export function limitOrderIssue(q: Quote, qty: string, price: string, reduceOnly: boolean, side?: 'BUY' | 'SELL') {
  if (q.venue === 'ASTER') return asterOrderIssue(q, qty, price, reduceOnly, side);
  if (q.venue !== 'HYPERLIQUID') return lighterOrderIssue(q, qty, price, reduceOnly);
  if (!mainHyperliquidQuote(q) || !q.rule) return 'Hyperliquid 主盘交易规格不可用';
  const px = new D(price), size = new D(qty);
  if (!px.gt(0) || !px.mod(q.rule.tick).isZero() || (!px.isInteger() && px.sd() > 5) ||
      size.lt(q.rule.min) || size.gt(q.rule.maxLimit) || !size.mod(q.rule.step).isZero()) {
    return 'Hyperliquid 限价或数量超出合约规格';
  }
  if (px.mul(size).gt(HL_MAX_NOTIONAL)) return 'Hyperliquid 超过单笔限价委托金额上限';
  if (!reduceOnly && px.mul(size).lt(q.rule.minNotional ?? '10')) return 'Hyperliquid 低于开仓最低名义额';
}
