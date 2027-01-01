import Decimal from '../vendor/decimal.mjs';

export const Exact = Decimal.clone({ precision: 144 });

// 只有数量强制决定每一笔的归属时，才能核对毫秒内的进度。整笔纳入或排除，不用价格、成交号或返回顺序选取。
export function forcedPrefix<T extends { qty: string; at: number }>(sorted: T[], filled: string) {
  let needed = new Exact(filled);
  const selected = new Set<T>();
  for (let start = 0; start < sorted.length;) {
    let end = start, available = new Exact(0);
    while (end < sorted.length && sorted[end].at === sorted[start].at) {
      available = available.plus(sorted[end++].qty);
    }
    const group = sorted.slice(start, end);
    if (needed.gte(available)) {
      for (const t of group) selected.add(t);
      needed = needed.minus(available);
      start = end;
      continue;
    }
    for (const t of group.sort((a, b) => new Exact(b.qty).cmp(a.qty))) {
      available = available.minus(t.qty);
      if (needed.lt(t.qty)) continue;
      // 当前笔放得下，余下所有笔合起来却不够，说明当前笔必在其中。否则保留待核。
      if (needed.lte(available)) return;
      selected.add(t);
      needed = needed.minus(t.qty);
    }
    if (needed.isZero()) return selected;
    return;
  }
  if (needed.isZero()) return selected;
}
