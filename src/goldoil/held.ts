import { add, cmp, sub } from '../decimal.ts';
import type { JobFillHistory, JobFills } from '../legs/job-history.ts';

/** Holdings per account. Uncertainty remains visible for each affected contract and side. */
export interface GoldOilHeld { long: Record<string, string>; short: Record<string, string>; uncertain: { long: string[]; short: string[] } }

/** Reduce each account's gold-oil history in creation order. CL/BZ at the venue also contain other oil trades. */
export function createGoldOilHeld(history: JobFillHistory): () => Record<string, GoldOilHeld> {
  let scanned = 0;
  const cache = new Map<string, { row: number; createdAt: number; key: string; fills: JobFills | null }>();
  return () => {
    const { through, rows } = history.newer('goldoil', scanned);
    for (const { id, row, createdAt } of rows) cache.set(id, { row, createdAt, key: '', fills: null });
    scanned = through;
    const seen = new Set<string>();
    for (const { id, key } of history.versions([...cache.keys()])) {
      seen.add(id);
      const entry = cache.get(id)!;
      if (entry.key === key) continue;
      entry.fills = history.fills(id);
      entry.key = key;
    }
    for (const id of cache.keys()) if (!seen.has(id)) cache.delete(id);

    const held: Record<string, GoldOilHeld> = {};
    // A close can consume only the net position accumulated before that job.
    const ordered = [...cache.values()].sort((a, b) => a.createdAt - b.createdAt || a.row - b.row);
    for (const { fills } of ordered) {
      if (!fills) continue;
      for (const leg of fills.legs) {
        const sides = held[leg.accountKey] ??= { long: {}, short: {}, uncertain: { long: [], short: [] } };
        const prior = sides[leg.side][leg.symbol] ?? '0';
        const next = fills.action === 'open' ? add(prior, leg.filled) : sub(prior, leg.filled);
        sides[leg.side][leg.symbol] = cmp(next, '0') < 0 ? '0' : next;
        if (leg.uncertain && !sides.uncertain[leg.side].includes(leg.symbol)) sides.uncertain[leg.side].push(leg.symbol);
      }
    }
    return held;
  };
}
