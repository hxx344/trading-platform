import type { PerpetualSpread } from '../../../src/vendor/perpetual-spreads.ts';

// The ranking selector shares unchanged, immutable rows between ticks. Avoid
// serializing thousands of unchanged identities again on each history batch.
const keys = new WeakMap<PerpetualSpread, string>();
export function rankingKey(row: PerpetualSpread) {
  const cached = keys.get(row);
  if (cached) return cached;
  const { base, long, short } = row;
  const key = JSON.stringify([base, long.exchange, long.symbol, long.listedAt, long.historyIdentity,
    short.exchange, short.symbol, short.listedAt, short.historyIdentity]);
  keys.set(row, key);
  return key;
}

/** Only current matches can occupy a slot. Fill vacancies with newcomers in
 * current rank order before appending the rest. Never retain an old quote. */
export function keepPositions<T>(current: T[], previous: readonly string[], key: (item: T) => string, through = previous.length): T[] {
  if (!previous.length || current.length < 2) return current;
  const remaining = new Map<string, T>();
  for (const item of current) remaining.set(key(item), item);
  const slots = previous.map(id => {
    const match = remaining.get(id);
    remaining.delete(id);
    return match;
  });
  const newcomers = remaining.values();
  const result: T[] = [];
  // When the list shrinks, draw from below the visible page instead of
  // shifting every subsequent row. In grouped mode only the groups have
  // page slots: first preserve pair order within each coin (through = 0).
  const end = Math.min(through, slots.length, current.length);
  let next = end;
  for (let i = 0; i < end; i++) {
    let item = slots[i] ?? newcomers.next().value;
    while (item === undefined && next < slots.length) item = slots[next++];
    if (item !== undefined) result.push(item);
  }
  for (; next < slots.length; next++) if (slots[next] !== undefined) result.push(slots[next]!);
  for (const item of newcomers) result.push(item);
  return result;
}
