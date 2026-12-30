import type Decimal from '../../../src/vendor/decimal.mjs';
import type { Book } from '../../../src/crossex/market.ts';
import { commonStep, D, walkBook } from '../../../src/crossex/pair-pricing.ts';

type Range = { min: Decimal; max: Decimal };

export type Row = {
  longAt: number;
  shortAt: number;
  step: string;
  ranges: Range[];
  minimum?: string;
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
  maxValue?: Decimal;
  orderIssue?: (qty: string, last: string) => string | undefined;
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

/** A terminal price applies only to (previous cumulative size, new cumulative size].
 * Require both the order at that price and its actual sweep to meet notional limits.
 * Within a level the sweep value is qty × price + the offset from preceding fills. */
function rangesFor(leg: Leg, step: Decimal) {
  const ranges: Range[] = [];
  let size = new D(0), value = new D(0);
  for (const [price, quantity] of leg.levels) {
    const offset = value.minus(size.times(price));
    const first = floorStep(size, step).plus(step);
    size = size.plus(quantity);
    value = value.plus(new D(price).times(quantity));
    const minValue = leg.minValue.minus(D.min(offset, 0));
    const min = ceilStep(D.max(leg.min, first, minValue.div(price)), step);
    let end = D.min(leg.max, size);
    if (leg.maxValue) end = D.min(end, leg.maxValue.minus(D.max(offset, 0)).div(price));
    const max = floorStep(end, step);
    if (min.gt(max)) continue;
    // Limit-only venues also check the price tick, significant digits and mark-price band.
    if (leg.orderIssue?.(min.toFixed(), price) || leg.orderIssue?.(max.toFixed(), price)) continue;
    ranges.push({ min, max });
  }
  return ranges;
}

function intersection(a: Range[], b: Range[], step: Decimal) {
  const ranges: Range[] = [];
  for (let i = 0, j = 0; i < a.length && j < b.length;) {
    const left = a[i], right = b[j];
    const min = ceilStep(D.max(left.min, right.min), step);
    const max = floorStep(D.min(left.max, right.max), step);
    if (min.lte(max)) ranges.push({ min, max });
    if (left.max.lte(right.max)) i++;
    if (right.max.lte(left.max)) j++;
  }
  return ranges;
}

export function commonMinimum(a: Row, b: Row) {
  const shared = intersection(a.ranges, b.ranges, commonStep(a.step, b.step));
  return shared[0]?.min.toFixed();
}

export function comparisonSkew(a: Row, b: Row) {
  const times = [a.longAt, a.shortAt, b.longAt, b.shortAt];
  return Math.max(...times) - Math.min(...times) > 2000;
}

/** All levels, step sizes and limits are in the same base units before either book is swept. */
export function sweep(long: Leg, short: Leg, quantity: string, cashUnit: string) {
  const step = commonStep(long.step.toFixed(), short.step.toFixed());
  const total = (leg: Leg) => leg.levels.reduce((sum, [, size]) => sum.plus(size), new D(0));
  const depth = floorStep(D.min(total(long), total(short)), step);
  const ranges = intersection(rangesFor(long, step), rangesFor(short, step), step);
  const min = ranges[0]?.min;
  const max = ranges.at(-1)?.max;
  const row: Row = {
    longAt: long.at, shortAt: short.at, step: step.toFixed(), ranges,
    minimum: min?.toFixed(), depth: depth.toFixed(),
    cashUnit, capacitySource: min ? '账户可开量待核' : '盘口内没有满足两腿开仓规则的数量',
  };
  const qty = validQuantity(quantity) ? new D(quantity) : null;
  if (!qty) row.issue = '请输入正数';
  else if (!qty.mod(step).isZero()) row.issue = '数量不符合共同步长';
  else if (qty.lt(long.min) || qty.lt(short.min)) row.issue = '低于最小开仓量';
  else if (qty.gt(depth)) row.issue = '两腿深度不足，无法足量成交';
  else if (qty.gt(long.max) || qty.gt(short.max)) row.issue = '超过单笔数量上限';
  else {
    const buy = walkBook(long.levels, qty), sell = walkBook(short.levels, qty);
    if (!buy || !sell) row.issue = '盘口无法足量成交';
    else if (!ranges.some(r => qty.gte(r.min) && qty.lte(r.max))) {
      row.issue = long.orderIssue?.(quantity, buy.last.toFixed()) ?? short.orderIssue?.(quantity, sell.last.toFixed()) ??
        ((long.maxValue && buy.value.gt(long.maxValue)) || (short.maxValue && sell.value.gt(short.maxValue))
          ? '成交金额超过单笔名义上限' : '末档或成交金额低于开仓要求');
    } else {
      row.prices = [buy.value.div(qty).toFixed(), sell.value.div(qty).toFixed()];
      row.spread = sell.value.div(buy.value).minus(1).times(10_000).toFixed();
      return { row, min, max, fill: { buy: buy.value, sell: sell.value, qty } };
    }
  }
  return { row, min, max, fill: null };
}

export function available(row: Row, source: string, limit: Decimal) {
  const qty = floorStep(limit, new D(row.step));
  const range = row.ranges.findLast(r => r.min.lte(qty));
  if (!range) row.capacitySource = source + ' · 不足最小开仓量';
  else {
    row.capacity = D.min(qty, range.max).toFixed();
    row.capacitySource = source;
  }
}

export function evaluate(fn: () => Estimate): Estimate {
  try { return fn(); }
  catch (error) { return { error: error instanceof Error ? error.message : '合约或盘口待核' }; }
}
