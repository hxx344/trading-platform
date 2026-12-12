import { nearestBarrels } from '../barrels.ts';
import { reject, type Instrument } from '../contracts.ts';
import { bandEdge, cmp, fromUnits, min, sub, units } from '../decimal.ts';
import { meetsThreshold, type LadderSizing, type NativeBooks, type NativeLadder } from '../native-contracts.ts';

const scale = units('1');
const max = (a: string, b: string) => cmp(a, b) > 0 ? a : b;
const ceil = (n: bigint, d: bigint) => (n + d - 1n) / d;
const lots = (amount: string, price: string, step: bigint) => units(amount) * scale / (units(price) * step);
const smallest = (...values: bigint[]) => values.reduce((a, b) => a < b ? a : b);

/** Freeze the approved base-asset ceilings. Lower prices must never grow these ceilings. */
export function sizeLadder(instruments: readonly [Instrument, Instrument], books: NativeBooks, slippageBps: number): LadderSizing {
  const [long, short] = instruments;
  if (instruments.some(i => units(i.quantityStep) * units(i.contractSize) % scale !== 0n)) {
    return reject('native_step', '合约数量步长超出可精确换算范围');
  }
  const [minQuantity, next] = nearestBarrels('0', instruments);
  const step = sub(next, minQuantity);
  const legLimit = (i: Instrument) => units(min(i.maxQuantity, i.maxMarketQuantity)) * units(i.contractSize) / scale;
  const maxQuantity = fromUnits(smallest(legLimit(long), legLimit(short)) / units(step) * units(step));
  const price = max(max(books[0].ask, books[1].ask), bandEdge(books[0].ask, slippageBps, 'up', long.tickSize));
  return { price, step, minQuantity, maxQuantity, minNotional: max(long.minNotional, short.minNotional) };
}

export function ladderTargets(ladder: NativeLadder) {
  const sizing = ladder.sizing ?? reject('native_ladder', '金额梯度缺少已确认的换算依据');
  const step = units(sizing.step);
  return ladder.levels.map(level => fromUnits(lots(level.targetUsdt, sizing.price, step) * step));
}

function minimumLots(ladder: NativeLadder, books: NativeBooks) {
  const sizing = ladder.sizing!;
  const minValue = max(ladder.minOrderUsdt, sizing.minNotional);
  const step = units(sizing.step);
  const count = ceil(units(minValue) * scale, units(min(books[0].bid, books[1].bid)) * step);
  return count * step < units(sizing.minQuantity) ? units(sizing.minQuantity) / step : count;
}

/** Leave enough for a final open when a split into legal orders is possible. */
function clip(remaining: bigint, limit: bigint, minimum: bigint) {
  if (limit < minimum || remaining < minimum) return 0n;
  if (remaining <= limit) return remaining;
  if (remaining - limit < minimum && remaining >= 2n * minimum) return remaining - minimum;
  return limit;
}

export function initialLadderQuantity(ladder: NativeLadder, books: NativeBooks) {
  const sizing = ladder.sizing!;
  const step = units(sizing.step), minimum = minimumLots(ladder, books);
  const limit = smallest(lots(ladder.maxOrderUsdt, sizing.price, step), units(sizing.maxQuantity) / step);
  if (limit < minimum) reject('native_ladder', '单笔上限不足以满足两所步长、最小金额和开仓下限，请调整金额');
  const targets = ladderTargets(ladder);
  for (const [index, target] of targets.entries()) {
    const increment = units(target) - units(targets[index - 1] ?? '0');
    if (increment < minimum * step) reject('native_ladder', `第 ${index + 1} 档增量不足，按当前盘口至少需要 ${fromUnits(minimum * step)} 个标的单位`);
  }
  return fromUnits(clip(units(targets[0]!) / step, limit, minimum) * step);
}

export interface LadderMove { action: 'open' | 'close'; quantity: string; index: number; openCap?: string }

/** A lower tier's close threshold also unwinds all higher tiers. Use the confirmed grid even after a partial fill. */
export function ladderClose(ladder: NativeLadder, held: string, books: NativeBooks): LadderMove | null {
  if (held === '0') return null;
  const sizing = ladder.sizing!, step = units(sizing.step);
  const targets = ladderTargets(ladder);
  const index = ladder.levels.findIndex(level => meetsThreshold('close', books, level.closePercent));
  if (index < 0) return null;
  const amount = units(held) - units(targets[index - 1] ?? '0');
  if (amount <= 0n) return null;
  const minimum = units(sizing.minQuantity) / step;
  const limit = smallest(lots(ladder.maxOrderUsdt, sizing.price, step), units(sizing.maxQuantity) / step);
  const count = clip(amount / step, limit, minimum);
  if (!count) {
    if (index === 0) reject('native_position', '剩余持仓低于两所共同最小数量，请人工核对', 409);
    return null;
  }
  return { action: 'close', quantity: fromUnits(count * step), index };
}

/** Recheck the whole tier's value at both current asks, then bind the remaining budget to this job. */
export function ladderOpen(ladder: NativeLadder, held: string, books: NativeBooks): LadderMove | null {
  const sizing = ladder.sizing!, step = units(sizing.step);
  const index = ladder.levels.findLastIndex(level => meetsThreshold('open', books, level.openPercent));
  if (index < 0) return null;
  const level = ladder.levels[index]!;
  const price = max(books[0].ask, books[1].ask);
  const target = smallest(lots(level.targetUsdt, price, step), lots(level.targetUsdt, sizing.price, step));
  const limit = smallest(lots(ladder.maxOrderUsdt, price, step), units(sizing.maxQuantity) / step);
  const quantity = clip(target - units(held) / step, limit, minimumLots(ladder, books)) * step;
  if (!quantity) return null;
  // The executor checks a single order at send time. Scale the whole tier cap to that order's share.
  const openCap = fromUnits(smallest(units(ladder.maxOrderUsdt), units(level.targetUsdt) * quantity / (units(held) + quantity)));
  return { action: 'open', quantity: fromUnits(quantity), index, openCap };
}
