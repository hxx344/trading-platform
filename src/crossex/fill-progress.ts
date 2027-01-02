import Decimal from '../vendor/decimal.mjs';

export const Exact = Decimal.clone({ precision: 144 });

// 只有数量强制决定每一笔的归属时，才能核对毫秒内的进度。整笔纳入或排除，不用价格、成交号或返回顺序选取。
export function forcedPrefix<T extends { qty: string; at: number }>(sorted: T[], filled: string,
  samePrice?: (left: T, right: T) => boolean) {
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
    group.sort((a, b) => new Exact(b.qty).cmp(a.qty));
    let equalEnd = 0;
    for (const [i, t] of group.entries()) {
      available = available.minus(t.qty);
      if (needed.lt(t.qty)) continue;
      if (needed.lte(available)) {
        // 只核对分段金额时，同毫秒、同量、同价的分笔可以互换。只有排除整组
        // 后余量不足，才确定至少还需一笔。不能按价格挑选不同价的等量成交。
        if (!samePrice) return;
        if (equalEnd <= i) {
          equalEnd = i + 1;
          while (equalEnd < group.length && group[equalEnd].qty === t.qty && samePrice(t, group[equalEnd])) equalEnd++;
        }
        const others = available.minus(new Exact(t.qty).times(equalEnd - i - 1));
        if (needed.lte(others)) return;
      }
      selected.add(t);
      needed = needed.minus(t.qty);
    }
    if (needed.isZero()) return selected;
    return;
  }
  if (needed.isZero()) return selected;
}
