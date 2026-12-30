import type Decimal from '../vendor/decimal.mjs';
import { pepeHedge } from './pepe.ts';
import { D } from './guards.ts';
import { conflict } from './ledger.ts';
import type { Order } from './types.ts';

export const down = (v: Decimal, step: string) => v.div(step).floor().times(step);
export const up = (v: Decimal, step: string) => v.div(step).ceil().times(step);

// PEPE 双 FOK 换盘和重启补齐都要遵守首腿已成交价格对应的最低价差。
export function pepeSecondLimit(sizes: NonNullable<ReturnType<typeof pepeHedge>>, aFirst: boolean, first: Order,
  buy: boolean, spreadBps: string, tick: string, limit: Decimal) {
  const anchor = new D(first.average ?? first.price).mul(aFirst ? sizes.b : sizes.a).div(aFirst ? sizes.a : sizes.b);
  const ratio = new D(1).plus(new D(spreadBps).div(10_000));
  if (!anchor.gt(0) || ratio.lt(0)) throw conflict('首腿成交价或价差无效');
  if (ratio.isZero()) return limit;
  return buy ? D.min(limit, down(anchor.div(ratio), tick)) : D.max(limit, up(anchor.times(ratio), tick));
}

export function fillableWithinLimit(levels: readonly [string, string][], limit: Decimal, buy: boolean): Decimal {
  let total = new D(0);
  for (const [px, sz] of levels) {
    if (buy ? new D(px).gt(limit) : new D(px).lt(limit)) break;
    total = total.plus(sz);
  }
  return total;
}
