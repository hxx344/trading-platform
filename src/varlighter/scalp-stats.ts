// 剥头皮实盘订单的延时、成交率与没对上原因的汇总（docs/dexspread.md 第 53 节）。
// 纯函数：只读成交历史与在途持仓里的订单记录，不碰行情、库与状态机。
import { IOC_MISS_TEXT } from './orders.ts';
import type { ScalpClosedTrade, ScalpLiveOrder, ScalpLivePosition, ScalpOpenMiss, ScalpOrderRole } from './scalp-live.ts';

/** 订单记录里 path 的采样间隔与最多格数（覆盖发单后 1.2 秒）。 */
export const SCALP_PATH_STEP_MS = 100;
export const SCALP_PATH_MAX = 13;

export interface ScalpDist { n: number; p50: number | null; p90: number | null; max: number | null }
export interface ScalpOrderTiming { matchedAt: number | null; sendToMatchMs: number | null; matchToAckMs: number | null }
export type ScalpTimedOrder = ScalpLiveOrder & ScalpOrderTiming;

export interface ScalpStatsGroup {
  /** 统计覆盖的最早与最晚发单时刻；没有订单时为 null。 */
  from: number | null;
  to: number | null;
  orders: {
    sent: number; filled: number; iocMiss: number; otherZero: number; fillRate: number | null;
    byRole: Record<ScalpOrderRole, { sent: number; filled: number }>;
  };
  latency: { prepMs: ScalpDist; httpMs: ScalpDist; sendToMatchMs: ScalpDist; matchToAckMs: ScalpDist };
  slippageBps: ScalpDist & { mean: number | null };
  miss: {
    /** IOC 没对上的订单里，回报时刻对手价越过限价多少基点（正数为越过）。 */
    gapBps: ScalpDist;
    /** 发单后第 ms 毫秒对手价仍在限价以内的订单数 n，of 为那一格有价的订单数。只按一档价格估计，不看挂单量。 */
    fillableAtMs: { ms: number; n: number; of: number }[];
  };
  trades: { clean: { n: number; netUsd: number }; withZeroFill: { n: number; netUsd: number } };
}

export interface ScalpStatsView {
  /** 成交历史笔数（最多 SCALP_HISTORY_LIMIT）与在途持仓数；统计只覆盖这些。 */
  historyTrades: number;
  activePositions: number;
  /** 零成交的开仓单不形成成交记录，另存最近 100 笔；这里是计入统计的笔数与其中最早的发单时刻（v0.167.0 之前的没有记录）。 */
  openMisses: { n: number; since: number | null };
  all: ScalpStatsGroup;
  byPair: Record<string, ScalpStatsGroup>;
}

// 订单记录带结构化的 iocMiss 时以它为准；v0.167.0 之前的记录没有这一项，退回按回报文字判断。
const isIocMiss = (order: ScalpLiveOrder): boolean => order.iocMiss === true || IOC_MISS_TEXT.test(typeof order.status === 'string' ? order.status : '');
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

function dist(values: number[]): ScalpDist {
  if (!values.length) return { n: 0, p50: null, p90: null, max: null };
  const sorted = [...values].sort((a, b) => a - b);
  const at = (p: number) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]!;
  return { n: sorted.length, p50: at(0.5), p90: at(0.9), max: sorted[sorted.length - 1]! };
}

/** 订单的撮合时刻与延时拆分；matchedAt 来自交易所成交明细，没有同步到或没成交时三项都是 null。 */
export function scalpOrderTiming(order: ScalpLiveOrder, matchedAt: number | null): ScalpOrderTiming {
  if (!finite(matchedAt) || !(order.filledQty > 0)) return { matchedAt: null, sendToMatchMs: null, matchToAckMs: null };
  return {
    matchedAt,
    sendToMatchMs: finite(order.sentAt) ? matchedAt - order.sentAt : null,
    matchToAckMs: finite(order.ackAt) ? order.ackAt - matchedAt : null,
  };
}

interface Merged { pairKey: string; order: ScalpLiveOrder; filled: boolean; matchedAt: number | null }

function group(orders: Merged[], trades: ScalpClosedTrade[]): ScalpStatsGroup {
  const byRole: ScalpStatsGroup['orders']['byRole'] = { open: { sent: 0, filled: 0 }, flip: { sent: 0, filled: 0 }, close: { sent: 0, filled: 0 } };
  const prep: number[] = [], http: number[] = [], toMatch: number[] = [], toAck: number[] = [], slip: number[] = [], gap: number[] = [];
  const fillable = Array.from({ length: SCALP_PATH_MAX }, (_, i) => ({ ms: i * SCALP_PATH_STEP_MS, n: 0, of: 0 }));
  const unknownRole = { sent: 0, filled: 0 }; // 认不出用途的订单只进合计，不混进任何一类
  let filled = 0, iocMiss = 0, otherZero = 0, from: number | null = null, to: number | null = null;
  for (const { order, filled: isFilled, matchedAt } of orders) {
    const role = Object.hasOwn(byRole, order.role) ? byRole[order.role] : unknownRole;
    role.sent++;
    if (finite(order.sentAt)) {
      from = from === null ? order.sentAt : Math.min(from, order.sentAt);
      to = to === null ? order.sentAt : Math.max(to, order.sentAt);
    }
    if (finite(order.prepMs)) prep.push(order.prepMs);
    if (finite(order.httpMs)) http.push(order.httpMs);
    if (isFilled) {
      filled++;
      role.filled++;
      if (finite(order.slippageBps)) slip.push(order.slippageBps);
      const timing = scalpOrderTiming(order, matchedAt);
      if (timing.sendToMatchMs !== null) toMatch.push(timing.sendToMatchMs);
      if (timing.matchToAckMs !== null) toAck.push(timing.matchToAckMs);
      continue;
    }
    if (!isIocMiss(order)) { otherZero++; continue; }
    iocMiss++;
    if (!(order.limitPrice > 0)) continue;
    const buy = order.side === 'buy';
    const within = (price: number) => (buy ? price <= order.limitPrice : price >= order.limitPrice);
    const ack = order.quotes?.ack?.ent;
    const ackPrice = Array.isArray(ack) ? (buy ? ack[1] : ack[0]) : null;
    if (finite(ackPrice) && ackPrice > 0) gap.push(((buy ? ackPrice - order.limitPrice : order.limitPrice - ackPrice) / order.limitPrice) * 10_000);
    if (Array.isArray(order.path)) {
      for (let i = 0; i < fillable.length && i < order.path.length; i++) {
        const price = order.path[i];
        if (!finite(price) || !(price > 0)) continue;
        fillable[i]!.of++;
        if (within(price)) fillable[i]!.n++;
      }
    }
  }
  const clean = { n: 0, netUsd: 0 }, withZeroFill = { n: 0, netUsd: 0 };
  for (const trade of trades) {
    const zero = Array.isArray(trade.orders) && trade.orders.some(order => Boolean(order) && typeof order === 'object' && !(order.filledQty > 0));
    const bucket = zero ? withZeroFill : clean;
    bucket.n++;
    if (finite(trade.netUsd)) bucket.netUsd += trade.netUsd;
  }
  return {
    from, to,
    orders: { sent: orders.length, filled, iocMiss, otherZero, fillRate: orders.length ? filled / orders.length : null, byRole },
    latency: { prepMs: dist(prep), httpMs: dist(http), sendToMatchMs: dist(toMatch), matchToAckMs: dist(toAck) },
    slippageBps: { ...dist(slip), mean: slip.length ? slip.reduce((sum, value) => sum + value, 0) / slip.length : null },
    miss: { gapBps: dist(gap), fillableAtMs: fillable.filter(cell => cell.of > 0) },
    trades: { clean, withZeroFill },
  };
}

/**
 * 按配对与合计汇总。同一自编号只算一笔：反手成交会同时记在旧仓与新仓上，任一条有成交就算成交。
 * matchedAtOf 按自编号给出交易所撮合时刻，查不到给 null。
 */
export function scalpStats(
  trades: readonly ScalpClosedTrade[],
  positions: readonly ScalpLivePosition[],
  matchedAtOf: (clientId: number) => number | null,
  openMisses: readonly ScalpOpenMiss[] = [],
): ScalpStatsView {
  const merged = new Map<number, Merged>();
  const add = (pairKey: string, orders: unknown) => {
    if (!Array.isArray(orders)) return;
    for (const order of orders as ScalpLiveOrder[]) {
      if (!order || typeof order !== 'object' || !finite(order.clientId)) continue;
      const isFilled = order.filledQty > 0;
      const prev = merged.get(order.clientId);
      if (!prev) merged.set(order.clientId, { pairKey, order, filled: isFilled, matchedAt: null });
      else if (isFilled && !prev.filled) { prev.filled = true; prev.order = order; }
    }
  };
  for (const trade of trades) add(trade.pairKey, trade.orders);
  for (const position of positions) add(position.pairKey, position.orders);
  let missCount = 0, missSince: number | null = null;
  for (const miss of openMisses) {
    if (!miss || typeof miss.pairKey !== 'string' || !miss.order || typeof miss.order !== 'object' || merged.has(miss.order.clientId)) continue;
    add(miss.pairKey, [miss.order]);
    if (!merged.has(miss.order.clientId)) continue;
    missCount++;
    if (finite(miss.order.sentAt)) missSince = missSince === null ? miss.order.sentAt : Math.min(missSince, miss.order.sentAt);
  }
  for (const item of merged.values()) {
    if (!item.filled) continue;
    try { item.matchedAt = matchedAtOf(item.order.clientId); } catch { item.matchedAt = null; }
  }
  const all = [...merged.values()];
  const pairKeys = [...new Set([...all.map(item => item.pairKey), ...trades.map(trade => trade.pairKey)])].sort();
  const byPair: Record<string, ScalpStatsGroup> = {};
  for (const key of pairKeys) byPair[key] = group(all.filter(item => item.pairKey === key), trades.filter(trade => trade.pairKey === key));
  return { historyTrades: trades.length, activePositions: positions.length, openMisses: { n: missCount, since: missSince }, all: group(all, [...trades]), byPair };
}
