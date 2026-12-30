import type Decimal from '../../../src/vendor/decimal.mjs';
import type { Book } from '../../../src/crossex/market.ts';
import { commonStep, D, walkBook } from '../../../src/crossex/pair-pricing.ts';

export type Row = {
  at: number;
  step: string;
  minimum: string;
  depth: string;
  issue?: string;
  prices?: [string, string];
  spread?: string;
  fees?: string;
  feeSource?: string;
  margin?: string;
  marginSource?: string;
  utilization?: string;
  cashUnit: string;
  capacity?: string;
  capacitySource: string;
};

export type Estimate = Row | { error: string };
export type Leg = {
  levels: Book['asks'];
  at: number;
  step: Decimal;
  min: Decimal;
  max: Decimal;
  minValue: Decimal;
};

const positive = /^\d{1,24}(?:\.\d{1,18})?$/;
export function validQuantity(text: string | undefined) {
  return !!text && positive.test(text) && new D(text).gt(0);
}

export function amount(text: unknown, zero = false) {
  if (typeof text === 'string' && positive.test(text) && (zero || new D(text).gt(0))) return new D(text);
  throw new Error('合约数量、限额或盘口数据无效');
}

export const floorStep = (qty: Decimal, step: Decimal) => qty.divToInt(step).times(step);
const ceilStep = (qty: Decimal, step: Decimal) => qty.div(step).ceil().times(step);

/** All levels, step sizes and limits are in the same base units before either book is swept. */
export function sweep(long: Leg, short: Leg, quantity: string, cashUnit: string) {
  const step = commonStep(long.step.toFixed(), short.step.toFixed());
  const total = (leg: Leg) => leg.levels.reduce((sum, [, size]) => sum.plus(size), new D(0));
  const depth = floorStep(D.min(total(long), total(short)), step);
  const max = floorStep(D.min(depth, long.max, short.max), step);
  const min = ceilStep(D.max(long.min, short.min,
    long.minValue.div(long.levels[0][0]), short.minValue.div(short.levels[0][0])), step);
  const row: Row = {
    at: Math.min(long.at, short.at), step: step.toFixed(), minimum: min.toFixed(), depth: depth.toFixed(),
    cashUnit, capacitySource: '账户可开量待核',
  };
  const qty = validQuantity(quantity) ? new D(quantity) : null;
  if (!qty) row.issue = '请输入正数';
  else if (!qty.mod(step).isZero()) row.issue = '数量不符合共同步长';
  else if (qty.lt(min)) row.issue = '低于最小开仓量或金额';
  else if (qty.gt(depth)) row.issue = '两腿深度不足，无法足量成交';
  else if (qty.gt(max)) row.issue = '超过单笔数量上限';
  else {
    const buy = walkBook(long.levels, qty), sell = walkBook(short.levels, qty);
    if (!buy || !sell) row.issue = '盘口无法足量成交';
    else if (qty.times(sell.last).lt(short.minValue)) row.issue = '空腿末档低于最小金额';
    else {
      row.prices = [buy.value.div(qty).toFixed(), sell.value.div(qty).toFixed()];
      row.spread = sell.value.div(buy.value).minus(1).times(10_000).toFixed();
      return { row, step, min, max, fill: { buy: buy.value, sell: sell.value, qty } };
    }
  }
  return { row, step, min, max, fill: null };
}

export function available(row: Row, source: string, limit: Decimal, min: Decimal, step: Decimal) {
  const qty = floorStep(limit, step);
  if (qty.lt(min) || !qty.isPositive() || qty.isZero()) row.capacitySource = source + ' · 不足最小开仓量';
  else {
    row.capacity = qty.toFixed();
    row.capacitySource = source;
  }
}

export function evaluate(fn: () => Estimate): Estimate {
  try { return fn(); }
  catch (error) { return { error: error instanceof Error ? error.message : '合约或盘口待核' }; }
}
