import Decimal from '../vendor/decimal.mjs';
import type { BookSpec, Quote } from './market.ts';
import { decimal, requireData, row, type Row } from './public-adapter.ts';

const D = Decimal.clone({ precision: 96 });

export interface LighterLimits {
  minQuote: string;
  maxQuote: string;
  maxBase: string;
  maxPrice: string;
  reduceOnly: boolean;
}

// CrossEx 对 Lighter 可返回空的单笔数量上限。原生协议限制为 48 位数量和 32 位价格，
// 另有独立的 USDC 名义上限。编码上限按原生精度换算，不能直接把金额当成数量。
export function nativeLimits(item: Row): LighterLimits | undefined {
  try {
    const reduceOnly = row(item.market_config).force_reduce_only;
    const unit = (places: unknown) => {
      requireData(/^([0-9]|1[0-8])$/.test(String(places)));
      return new D(10).pow(-Number(places));
    };
    requireData(unit(item.size_decimals).lte(unit(item.supported_size_decimals)) &&
      unit(item.price_decimals).lte(unit(item.supported_price_decimals)));
    const minQuote = decimal(item.min_quote_amount, 'nonnegative');
    const maxQuote = decimal(item.order_quote_limit);
    requireData(typeof reduceOnly === 'boolean' && new D(maxQuote).gte(minQuote));
    return {
      minQuote, maxQuote, reduceOnly,
      maxBase: unit(item.size_decimals).times(2 ** 48 - 1).toFixed(),
      maxPrice: unit(item.price_decimals).times(2 ** 32 - 1).toFixed(),
    };
  } catch { return; } // 缺交易规格仍保留原生行情。
}

export function lighterRule(info: Row, spec?: BookSpec) {
  const limits = spec?.lighter;
  requireData(limits && spec.tick === decimal(info.tick_size) && spec.step === decimal(info.lot_size));
  requireData(info.contract_size == null || decimal(info.contract_size) === '1');
  requireData(info.support_cross === 'true' || info.support_cross === true ||
    info.support_cross === 'false' || info.support_cross === false);
  const max = info.max_limit_size === null ? limits.maxBase : D.min(decimal(info.max_limit_size), limits.maxBase);
  const maxLimit = new D(max).div(spec.step).floor().times(spec.step);
  requireData(maxLimit.gte(decimal(info.min_size)));
  const minNotional = D.max(limits.minQuote, info.min_notional === null ? 0 : decimal(info.min_notional, 'nonnegative'));
  requireData(minNotional.lte(limits.maxQuote));
  return { maxLimit: maxLimit.toFixed(), maxMarket: '0', minNotional: minNotional.toFixed(), supportRpi: false };
}

// 预览、定价后重新读取的对冲腿、自动修复与单腿调整使用同一实际委托价核验。
export function lighterOrderIssue(q: Quote, qty: string, price: string, reduceOnly: boolean) {
  if (q.venue !== 'LIGHTER') return;
  const limits = q.bookSpec?.lighter;
  if (!limits || !q.rule) return 'Lighter 单笔限额不可用';
  if (!reduceOnly && limits.reduceOnly) return 'Lighter 当前仅允许减仓';
  const px = new D(price), size = new D(qty);
  if (!px.gt(0) || px.gt(limits.maxPrice) || !px.mod(q.rule.tick).isZero() ||
      !size.gt(0) || size.lt(q.rule.min) || size.gt(q.rule.maxLimit) || !size.mod(q.rule.step).isZero()) {
    return 'Lighter 限价或数量超出合约规格';
  }
  if (px.times(size).gt(limits.maxQuote)) return 'Lighter 超过单笔名义上限 ' + limits.maxQuote + ' USDC';
  if (!reduceOnly && px.times(size).lt(q.rule.minNotional ?? limits.minQuote)) return 'Lighter 低于开仓最低名义额';
}
