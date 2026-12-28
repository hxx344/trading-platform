import { reject, type Action } from '../contracts.ts';
import { fromUnits, min, units } from '../decimal.ts';
import { nativeMakerLeadIsShort, type LadderSizing, type NativeBooks, type NativeTicket, type NativeTimed } from '../native-contracts.ts';
import type { NativeRulePreview } from './execution.ts';
import { quantityGrid } from './ladder.ts';

export type TimedGrid = Omit<LadderSizing, 'price'>;
const scale = units('1');
const ceil = (n: bigint, d: bigint) => (n + d - 1n) / d;

/** 预览按执行顺序返回，分时行情和跨批缓存始终按多、空存放。 */
export function timedInputs(ticket: NativeTicket, legs: NativeRulePreview['legs'], quotes?: NativeBooks) {
  const reverse = nativeMakerLeadIsShort(ticket);
  const [long, short] = reverse ? [legs[1], legs[0]] : legs;
  const books: NativeBooks | undefined = reverse && quotes ? [quotes[1], quotes[0]] : quotes;
  return { grid: quantityGrid([long.instrument, short.instrument]), books };
}

/** Leave enough lots for every later order, including when a partial fill changes the split. */
export function timedQuantity(spec: NativeTimed, grid: TimedGrid, remaining: string, openBooks?: NativeBooks): string {
  const step = units(grid.step), left = units(remaining);
  if (step <= 0n || left <= 0n || left % step !== 0n || units(spec.totalQuantity) % step !== 0n) {
    return reject('native_step', `计划总量和余量须为两所共同步长 ${grid.step} 的正整数倍`);
  }
  const limit = units(min(grid.maxQuantity, spec.maxQuantity)) / step;
  const lots = left / step;
  let minimum = ceil(units(grid.minQuantity), step);
  if (minimum <= 0n || limit < minimum || lots < ceil(lots, limit) * minimum) {
    return reject('native_timed', '余量无法按两所最小数量和每批上限完整拆分，请核对');
  }
  const batches = ceil(lots, limit);
  if (openBooks) {
    const required = (floor: string, bid: string) => ceil(units(floor) * scale, units(bid) * step);
    for (const floor of [required(grid.longMinimum, openBooks[0].bid), required(grid.shortMinimum, openBooks[1].bid)]) {
      if (floor > minimum) minimum = floor;
    }
    if (lots < batches * minimum) reject('min_notional', '按当前价格拆分后不足两所最低开仓金额', 409);
  }
  const available = lots - (batches - 1n) * minimum;
  return fromUnits((limit < available ? limit : available) * step);
}

/** Apply the confirmed plan's total marked value limit proportionally to this new order. */
export function timedOpenCap(spec: NativeTimed, quantity: string, after: string): string {
  const cap = units(spec.maxLegUsdt!) * units(quantity) / units(after);
  if (cap <= 0n) return reject('native_budget', '分时计划的每腿开仓额度不足', 409);
  return fromUnits(cap);
}

/** Var requires positive slippage room. Keep the opposite leg pinned and round both limits inward. */
export function timedVarBound(action: Action, [long, short]: [string, string], threshold: string, bps: number): string {
  const numerator = units(short) * units('100'), ratio = units('100') + units(threshold);
  if (ratio <= 0n || numerator <= 0n) return reject('native_threshold', '价差阈值无效，未发送', 409);
  if (action === 'open') {
    const spreadLimit = numerator / ratio, protection = units(long) * BigInt(10_000 + bps) / 10_000n;
    const bound = spreadLimit < protection ? spreadLimit : protection;
    if (bound <= 0n) return reject('native_threshold', '价差保护限价无效，未发送', 409);
    return fromUnits(bound);
  }
  const spreadLimit = ceil(numerator, ratio), protection = ceil(units(long) * BigInt(10_000 - bps), 10_000n);
  const bound = spreadLimit > protection ? spreadLimit : protection;
  if (bound <= 0n) return reject('native_threshold', '价差保护限价无效，未发送', 409);
  return fromUnits(bound);
}
