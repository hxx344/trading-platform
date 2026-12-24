import { units } from '../../decimal.ts';
import { DAY_MS, finiteNum, round2, round4, type CapitalEfficiency, type JsonObj } from './types.ts';

// 同一批平仓的全生命周期本金日。开仓在左界以前时不截短分母，未平仓的占用不混入已实现收益。
export function closedCapital(items: JsonObj[], loop: boolean, until: number): CapitalEfficiency | undefined {
  const events = new Map<number, { delta: number; net: number }>();
  function event(at: number, delta: number, net: number) {
    const point = events.get(at) ?? { delta: 0, net: 0 };
    point.delta += delta;
    point.net += net;
    events.set(at, point);
  }
  let trades = 0, principal = 0;
  const ids = new Set<string>();
  for (const position of items) {
    if (position.mode !== 'live' || position.status !== 'closed') continue;
    // 仅平空、容差结仓和仍有抵押的记录不能用全额本金作分母。
    const bought = loop ? position.collateralApyRaw : position.apxQtyRaw;
    const sold = loop ? position.closedCollateralApyRaw : position.apxSoldRaw;
    const hedged = loop ? position.hedgeQty : position.hedgedStrcQty;
    const unwound = loop ? position.unwoundHedgeQty : position.unwoundStrcQty;
    if (typeof bought !== 'string' || !/^[1-9]\d*$/.test(bought) || bought !== sold ||
        typeof hedged !== 'string' || typeof unwound !== 'string' || (loop && position.borrowSharesRaw !== '0')) return;
    try { if (units(hedged) < 0n || units(hedged) !== units(unwound)) return; } catch { return; }
    const start = finiteNum(loop ? position.createdAt : position.openedAt);
    const end = finiteNum(position.closedAt);
    const net = finiteNum(loop ? position.realizedPnlUsdc : position.realizedPnlUsd);
    const raw = position.entryUsdcRaw;
    const amount = loop ? finiteNum(position.equityUsdc) :
      typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) / 1e6 : null;
    if (typeof position.id !== 'string' || !position.id || ids.has(position.id) ||
        amount === null || !Number.isFinite(amount) || amount <= 0 || net === null ||
        !start || !end || end <= start || end > until || start < 0) return;
    ids.add(position.id);
    event(start, amount, 0);
    event(end, -amount, net);
    principal += amount;
    trades++;
  }
  if (!trades) return;
  const times = [...events.keys()].sort((a, b) => a - b);
  let held = 0, peak = 0, last = times[0]!, days = 0, net = 0, high = 0, drawdown = 0;
  for (const time of times) {
    days += held * (time - last) / DAY_MS;
    const e = events.get(time)!;
    held += e.delta;
    net += e.net;
    high = Math.max(high, net);
    drawdown = Math.max(drawdown, high - net);
    peak = Math.max(held, peak);
    last = time;
  }
  if (!(days > 0)) return;
  const result = {
    trades, principalUsd: round2(principal), peakUsd: round2(peak),
    averageUsd: round2(days * DAY_MS / (last - times[0]!)), capitalDays: round4(days),
    dailyPer10k: round4(10000 * net / days), simpleAnnualPct: round2(36500 * net / days),
    returnPct: round4(100 * net / principal), netUsd: round2(net), realizedDrawdownUsd: round2(drawdown),
  };
  return Object.values(result).every(Number.isFinite) && result.capitalDays > 0 ? result : undefined;
}
