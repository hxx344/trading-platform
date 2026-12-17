import { nearestBarrels } from '../barrels.ts';
import { reject, type Instrument } from '../contracts.ts';
import { bandEdge, cmp, fromUnits, min, sub, units } from '../decimal.ts';
import type { LadderSizing, NativeBooks, NativeLadder } from '../native-contracts.ts';

const scale = units('1');
const max = (a: string, b: string) => cmp(a, b) > 0 ? a : b;
const ceil = (n: bigint, d: bigint) => (n + d - 1n) / d;
const lots = (amount: string, price: string, step: bigint) => units(amount) * scale / (units(price) * step);
const smallest = (...values: bigint[]) => values.reduce((a, b) => a < b ? a : b);

export function quantityGrid(instruments: readonly [Instrument, Instrument]): Omit<LadderSizing, 'price'> {
  const [long, short] = instruments;
  if (instruments.some(i => units(i.quantityStep) * units(i.contractSize) % scale !== 0n)) {
    return reject('native_step', '合约数量步长超出可精确换算范围');
  }
  const [minQuantity, next] = nearestBarrels('0', instruments);
  const step = sub(next, minQuantity);
  const legLimit = (i: Instrument) => units(min(i.maxQuantity, i.maxMarketQuantity)) * units(i.contractSize) / scale;
  const maxQuantity = fromUnits(smallest(legLimit(long), legLimit(short)) / units(step) * units(step));
  return { step, minQuantity, maxQuantity, longMinimum: long.minNotional, shortMinimum: short.minNotional };
}

/** Freeze the approved base-asset ceilings. Lower prices must never grow these ceilings. */
export function sizeLadder(instruments: readonly [Instrument, Instrument], books: NativeBooks, slippageBps: number): LadderSizing {
  const [long] = instruments;
  const grid = quantityGrid(instruments);
  const price = max(max(books[0].ask, books[1].ask), bandEdge(books[0].ask, slippageBps, 'up', long.tickSize));
  return { price, ...grid };
}

export function ladderTargets(ladder: NativeLadder) {
  const sizing = ladder.sizing ?? reject('native_ladder', '金额梯度缺少已确认的换算依据');
  const step = units(sizing.step);
  return ladder.levels.map(level => fromUnits(lots(level.targetUsdt, sizing.price, step) * step));
}

function minimumLots(ladder: NativeLadder, books: NativeBooks) {
  const sizing = ladder.sizing!;
  const step = units(sizing.step);
  const required = (floor: string, bid: string) => ceil(units(max(ladder.minOrderUsdt, floor)) * scale, units(bid) * step);
  const long = required(sizing.longMinimum, books[0].bid), short = required(sizing.shortMinimum, books[1].bid);
  const count = long > short ? long : short;
  return count * step < units(sizing.minQuantity) ? units(sizing.minQuantity) / step : count;
}

/** Reserve the minimum for every subsequent order whenever the entire amount can be split. */
function clip(remaining: bigint, limit: bigint, minimum: bigint) {
  if (limit < minimum || remaining < minimum) return 0n;
  const orders = ceil(remaining, limit);
  return remaining < orders * minimum ? limit : smallest(limit, remaining - (orders - 1n) * minimum);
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

/** Largest reduction first. Compute quantities before asking for size-dependent prices. */
export function closeCandidates(ladder: NativeLadder, held: string): LadderMove[] {
  if (held === '0') return [];
  const sizing = ladder.sizing!, step = units(sizing.step);
  const targets = ladderTargets(ladder);
  const total = units(held) / step;
  const minimum = units(sizing.minQuantity) / step;
  const limit = smallest(lots(ladder.maxOrderUsdt, sizing.price, step), units(sizing.maxQuantity) / step);
  if (limit < minimum || total < ceil(total, limit) * minimum) {
    reject('native_position', '剩余持仓无法按两所最小数量和单笔上限拆分，请人工核对', 409);
  }
  const candidates: LadderMove[] = [];
  for (let index = 0; index < targets.length; index++) {
    const amount = total - units(targets[index - 1] ?? '0') / step;
    if (amount < minimum) break;
    const proposed = clip(amount, limit, minimum);
    // An intermediate tier must leave a position that can still be closed in full.
    const count = smallest(proposed, total - ceil(total - proposed, limit) * minimum);
    if (count >= minimum) candidates.push({ action: 'close', quantity: fromUnits(count * step), index });
  }
  return candidates;
}

/** Null books give a probe quantity only. An order requires re-sizing with the quote for that quantity. */
export function openCandidate(ladder: NativeLadder, held: string, books: NativeBooks | null, index: number): LadderMove | null {
  const sizing = ladder.sizing!, step = units(sizing.step);
  const level = ladder.levels[index]!;
  const price = books ? max(sizing.price, max(books[0].ask, books[1].ask)) : sizing.price;
  const target = lots(level.targetUsdt, price, step);
  const limit = smallest(lots(ladder.maxOrderUsdt, price, step), units(sizing.maxQuantity) / step);
  const minimum = books ? minimumLots(ladder, books) : units(sizing.minQuantity) / step;
  const quantity = clip(target - units(held) / step, limit, minimum) * step;
  if (!quantity) return null;
  // The executor checks a single order at send time. Scale the whole tier cap to that order's share.
  const openCap = fromUnits(smallest(units(ladder.maxOrderUsdt), units(level.targetUsdt) * quantity / (units(held) + quantity)));
  return { action: 'open', quantity: fromUnits(quantity), index, openCap };
}
