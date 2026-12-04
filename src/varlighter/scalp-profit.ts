// 剥头皮盈利曲线与 90 天平仓流水统计（docs/dexspread.md 第 61 节）：
// - 将 ScalpClosedTrade 归一化为轻量持久化行 StoredScalpTrade（不含 orders JSON），兼容 v0.174（无返佣）、v0.175（80%）与 v0.176（130% 负净费率）；
// - 先全量逐笔计算窗口汇总与双口径最大回撤（返佣后净盈亏 / 返佣前现金净盈亏），再合并同毫秒成交，最后按保峰谷算法降采样；
// - 严格保持：终点累计与汇总一致、全局峰值/谷值/最大回撤零丢失、时间严格递增。
import type { ScalpClosedTrade } from './scalp-live.ts';

export const SCALP_PROFIT_RETENTION_DAYS = 90;
export const SCALP_PROFIT_HOUR_MS = 3_600_000;
export const SCALP_PROFIT_MAX_HOURS = SCALP_PROFIT_RETENTION_DAYS * 24;
export const SCALP_PROFIT_DEFAULT_HOURS = 168;
export const SCALP_PROFIT_MAX_POINTS = 1_000;
export const SCALP_PROFIT_DEFAULT_POINTS = 300;
export const SCALP_PROFIT_MAX_SCAN = 100_000;
export const SCALP_PROFIT_TRADE_RETRY_MAX = 64;

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);

export interface StoredScalpTrade {
  id: string;
  pairKey: string;
  symbol: string;
  entropySymbol: string;
  side: 'buy' | 'sell';
  openedAt: number;
  closedAt: number;
  qty: number;
  entryPrice: number;
  exitPrice: number;
  notionalUsd: number;
  grossUsd: number;
  feesUsd: number;
  grossFeesUsd: number;
  rebateUsd: number;
  netBeforeRebateUsd: number;
  netBeforeRebateBps: number;
  netUsd: number;
  netBps: number;
  reason: string;
  estimated: boolean;
}

export interface ScalpProfitReasonStat {
  trades: number;
  wins: number;
  netUsd: number;
  netBeforeRebateUsd: number;
}

export interface ScalpProfitSummary {
  trades: number;
  wins: number;
  losses: number;
  flat: number;
  winRate: number | null;
  grossUsd: number;
  feesUsd: number;
  grossFeesUsd: number;
  rebateUsd: number;
  netBeforeRebateUsd: number;
  netUsd: number;
  avgNetUsd: number | null;
  avgNetBps: number | null;
  avgNetBeforeRebateBps: number | null;
  grossProfitUsd: number;
  grossLossUsd: number;
  profitFactor: number | null;
  maxDrawdownUsd: number;
  maxDrawdownBeforeRebateUsd: number;
  bestTradeUsd: number | null;
  worstTradeUsd: number | null;
  bestTradeBps: number | null;
  worstTradeBps: number | null;
  withoutTop5Usd: number;
  medianHoldMs: number | null;
  notionalUsd: number;
  truncated: boolean;
  byReason: Record<string, ScalpProfitReasonStat>;
}

export interface ScalpProfitPoint {
  /** 平仓时刻（毫秒，严格递增）。 */
  t: number;
  /** 截至该点的累计成交笔数（从窗口起点算起）。 */
  cumTrades: number;
  /** 本时刻合并的成交笔数（通常为 1；同毫秒多笔平仓时 > 1）。 */
  count: number;
  /** 截至该点的累计含返佣净盈亏（美元，窗口起点归零）。 */
  cumNetUsd: number;
  /** 截至该点的累计返佣前现金净盈亏（美元，窗口起点归零）。 */
  cumNetBeforeRebateUsd: number;
  /** 截至该点的累计毛盈亏（美元，窗口起点归零）。 */
  cumGrossUsd: number;
  /** 截至该点的累计预期返佣（美元）。 */
  cumRebateUsd: number;
  /** 含返佣累计净盈亏自窗口峰值的回撤（<= 0，美元）。 */
  drawdownNetUsd: number;
  /** 返佣前累计现金净盈亏自窗口峰值的回撤（<= 0，美元）。 */
  drawdownBeforeRebateUsd: number;
  /** 本时刻单笔（或同刻合并）含返佣净盈亏变化（美元）。 */
  deltaNetUsd: number;
  /** 本时刻单笔（或同刻合并）返佣前净盈亏变化（美元）。 */
  deltaNetBeforeRebateUsd: number;
  /** 本时刻仅 1 笔成交时附带明细；同刻多笔合并时省略。 */
  pairKey?: string;
  side?: 'buy' | 'sell';
  reason?: string;
  netBps?: number;
  estimated?: boolean;
}

export function compareScalpTradesAsc(a: Pick<StoredScalpTrade, 'closedAt' | 'id'>, b: Pick<StoredScalpTrade, 'closedAt' | 'id'>): number {
  return a.closedAt - b.closedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** 将实盘平仓成交规范化为持久化流水行，兼容升级前无返佣字段的旧记录并保持费用与返佣守恒。 */
export function toStoredScalpTrade(trade: ScalpClosedTrade | null | undefined): StoredScalpTrade | null {
  if (!trade || typeof trade !== 'object') return null;
  const id = typeof trade.id === 'string' ? trade.id.trim().slice(0, 128) : '';
  const pairKey = typeof trade.pairKey === 'string' ? trade.pairKey.trim().slice(0, 128) : '';
  if (!id || !pairKey) return null;
  if (!finite(trade.closedAt) || trade.closedAt < 0) return null;
  if (!finite(trade.netUsd) || !finite(trade.grossUsd) || !finite(trade.feesUsd)) return null;
  const closedAt = Math.trunc(trade.closedAt);
  const openedAt = finite(trade.openedAt) && trade.openedAt >= 0 ? Math.trunc(trade.openedAt) : closedAt;
  const qty = finite(trade.qty) && trade.qty >= 0 ? trade.qty : 0;
  const entryPrice = finite(trade.entryPrice) && trade.entryPrice >= 0 ? trade.entryPrice : 0;
  const exitPrice = finite(trade.exitPrice) && trade.exitPrice >= 0 ? trade.exitPrice : 0;
  const notionalUsd = finite(trade.notionalUsd) && trade.notionalUsd >= 0 ? trade.notionalUsd : 0;
  const hasGrossFees = finite(trade.grossFeesUsd);
  const hasRebate = finite(trade.rebateUsd);
  let grossFeesUsd: number;
  let rebateUsd: number;
  if (hasGrossFees && hasRebate) {
    grossFeesUsd = trade.grossFeesUsd!;
    rebateUsd = trade.rebateUsd!;
  } else if (hasRebate) {
    rebateUsd = trade.rebateUsd!;
    grossFeesUsd = trade.feesUsd + rebateUsd;
  } else if (hasGrossFees) {
    grossFeesUsd = trade.grossFeesUsd!;
    rebateUsd = grossFeesUsd - trade.feesUsd;
  } else {
    grossFeesUsd = trade.feesUsd;
    rebateUsd = 0;
  }
  const netBeforeRebateUsd = finite(trade.netBeforeRebateUsd) ? trade.netBeforeRebateUsd : (trade.netUsd - rebateUsd);
  const netBps = finite(trade.netBps) ? trade.netBps : (notionalUsd > 0 ? (trade.netUsd / notionalUsd) * 10_000 : 0);
  const netBeforeRebateBps = finite(trade.netBeforeRebateBps)
    ? trade.netBeforeRebateBps
    : (notionalUsd > 0 ? (netBeforeRebateUsd / notionalUsd) * 10_000 : netBps);
  const reason = typeof trade.reason === 'string' && trade.reason.trim() ? trade.reason.trim().slice(0, 40) : 'unknown';
  const symbol = typeof trade.symbol === 'string' ? trade.symbol.trim().slice(0, 32) : '';
  const entropySymbol = typeof trade.entropySymbol === 'string' ? trade.entropySymbol.trim().slice(0, 48) : '';
  return {
    id,
    pairKey,
    symbol,
    entropySymbol,
    side: trade.side === 'sell' ? 'sell' : 'buy',
    openedAt,
    closedAt,
    qty,
    entryPrice,
    exitPrice,
    notionalUsd,
    grossUsd: trade.grossUsd,
    feesUsd: trade.feesUsd,
    grossFeesUsd,
    rebateUsd,
    netBeforeRebateUsd,
    netBeforeRebateBps,
    netUsd: trade.netUsd,
    netBps,
    reason,
    estimated: Boolean(trade.estimated),
  };
}

/** 启动时从 scalpLiveHistory 一次性回填近保留期内平仓成交，按 id 去重并按平仓时刻升序排列。 */
export function collectBackfillScalpTrades(history: readonly ScalpClosedTrade[], cutoff: number): StoredScalpTrade[] {
  const byId = new Map<string, StoredScalpTrade>();
  for (const item of history) {
    const stored = toStoredScalpTrade(item);
    if (!stored || stored.closedAt < cutoff) continue;
    if (!byId.has(stored.id)) byId.set(stored.id, stored);
  }
  return [...byId.values()].sort(compareScalpTradesAsc);
}

/** 将内存待重试成交与库内结果合并去重，避免写盘故障期间查询漏计最新成交（L093）。 */
export function mergePendingScalpTrades(
  dbRows: readonly StoredScalpTrade[],
  dbTotal: number,
  pendingRows: readonly StoredScalpTrade[],
  from: number,
  to: number,
  symbol: string | null,
  truncated: boolean,
  maxScan = SCALP_PROFIT_MAX_SCAN,
): { rows: StoredScalpTrade[]; total: number; truncated: boolean } {
  const matchedPending = pendingRows.filter(item => item.closedAt >= from && item.closedAt <= to && (!symbol || item.pairKey === symbol));
  if (!matchedPending.length) return { rows: [...dbRows], total: dbTotal, truncated };
  const map = new Map<string, StoredScalpTrade>();
  for (const row of dbRows) map.set(row.id, row);
  let added = 0;
  for (const row of matchedPending) {
    if (!map.has(row.id)) added++;
    map.set(row.id, row);
  }
  const merged = [...map.values()].sort(compareScalpTradesAsc);
  const nextTotal = Math.max(merged.length, dbTotal + added);
  if (merged.length > maxScan) {
    return { rows: merged.slice(merged.length - maxScan), total: nextTotal, truncated: true };
  }
  return { rows: merged, total: nextTotal, truncated };
}

/**
 * 保峰谷代表点降采样：
 * - 强制保留首点、尾点，以及含返佣/返佣前双口径的全局最高点、最低点与最深回撤点；
 * - 剩余预算按桶均分覆盖整个时间轴，每桶最多取 4 个代表点（桶内净盈亏最高、最低、最深回撤、桶末），
 *   严格满足 points.length <= maxPoints、终点一致、全局极值与最大回撤零丢失、时间严格递增。
 */
export function downsampleScalpProfitPoints(
  merged: readonly ScalpProfitPoint[],
  maxPoints: number,
): { points: ScalpProfitPoint[]; downsampled: boolean } {
  if (maxPoints <= 0) return { points: [], downsampled: false };
  if (merged.length <= maxPoints) return { points: [...merged], downsampled: false };
  if (maxPoints === 1) return { points: [merged[merged.length - 1]!], downsampled: true };

  const lastIdx = merged.length - 1;
  let maxNetIdx = 0;
  let minNetIdx = 0;
  let deepDdNetIdx = 0;
  let maxBeforeIdx = 0;
  let minBeforeIdx = 0;
  let deepDdBeforeIdx = 0;
  for (let i = 1; i < merged.length; i++) {
    const p = merged[i]!;
    if (p.cumNetUsd > merged[maxNetIdx]!.cumNetUsd) maxNetIdx = i;
    if (p.cumNetUsd < merged[minNetIdx]!.cumNetUsd) minNetIdx = i;
    if (p.drawdownNetUsd < merged[deepDdNetIdx]!.drawdownNetUsd) deepDdNetIdx = i;
    if (p.cumNetBeforeRebateUsd > merged[maxBeforeIdx]!.cumNetBeforeRebateUsd) maxBeforeIdx = i;
    if (p.cumNetBeforeRebateUsd < merged[minBeforeIdx]!.cumNetBeforeRebateUsd) minBeforeIdx = i;
    if (p.drawdownBeforeRebateUsd < merged[deepDdBeforeIdx]!.drawdownBeforeRebateUsd) deepDdBeforeIdx = i;
  }

  // 预算极小时按优先级截取，始终确保终点与含返佣最深回撤/极值在列。
  const priority = [lastIdx, deepDdNetIdx, maxNetIdx, minNetIdx, 0, deepDdBeforeIdx, maxBeforeIdx, minBeforeIdx];
  const selected = new Set<number>();
  for (const idx of priority) {
    if (selected.size >= maxPoints) break;
    selected.add(idx);
  }

  const remainingBudget = maxPoints - selected.size;
  const interiorCount = merged.length - 2;
  if (remainingBudget > 0 && interiorCount > 0) {
    // 每桶最多新增 4 个索引，按 Math.floor(remainingBudget / 4) 划分桶数确保全时间轴覆盖均匀且不超预算。
    const bucketCount = Math.max(1, Math.min(interiorCount, Math.floor(remainingBudget / 4)));
    for (let b = 0; b < bucketCount; b++) {
      const start = 1 + Math.floor((b * interiorCount) / bucketCount);
      const end = 1 + Math.floor(((b + 1) * interiorCount) / bucketCount);
      if (start >= end) continue;
      let bMax = start;
      let bMin = start;
      let bDd = start;
      for (let i = start + 1; i < end; i++) {
        const p = merged[i]!;
        if (p.cumNetUsd > merged[bMax]!.cumNetUsd) bMax = i;
        if (p.cumNetUsd < merged[bMin]!.cumNetUsd) bMin = i;
        if (p.drawdownNetUsd < merged[bDd]!.drawdownNetUsd) bDd = i;
      }
      const bLast = end - 1;
      for (const idx of [bMin, bMax, bDd, bLast]) {
        if (selected.size >= maxPoints) break;
        selected.add(idx);
      }
    }
  }

  const indices = [...selected].sort((a, b) => a - b);
  return { points: indices.map(i => merged[i]!), downsampled: true };
}

/** 基于按 (closedAt ASC, id ASC) 排序的成交流水，计算全量汇总、双口径回撤与（可选降采样）盈利曲线点。 */
export function buildScalpProfitSeries(
  tradesAsc: readonly StoredScalpTrade[],
  maxPoints: number,
  truncated = false,
): { summary: ScalpProfitSummary; points: ScalpProfitPoint[]; downsampled: boolean } {
  const n = tradesAsc.length;
  let wins = 0;
  let losses = 0;
  let flat = 0;
  let grossUsd = 0;
  let feesUsd = 0;
  let grossFeesUsd = 0;
  let rebateUsd = 0;
  let netBeforeRebateUsd = 0;
  let netUsd = 0;
  let sumNetBps = 0;
  let sumNetBeforeBps = 0;
  let grossProfitUsd = 0;
  let grossLossUsd = 0;
  let notionalUsd = 0;
  let peakNet = 0;
  let peakBefore = 0;
  let maxDrawdownUsd = 0;
  let maxDrawdownBeforeRebateUsd = 0;
  let bestTradeUsd: number | null = null;
  let worstTradeUsd: number | null = null;
  let bestTradeBps: number | null = null;
  let worstTradeBps: number | null = null;

  const byReasonMap = new Map<string, ScalpProfitReasonStat>();
  const holds: number[] = [];
  const netList: number[] = [];
  const merged: ScalpProfitPoint[] = [];

  for (let i = 0; i < n; i++) {
    const trade = tradesAsc[i]!;
    if (trade.netUsd > 0) {
      wins++;
      grossProfitUsd += trade.netUsd;
    } else if (trade.netUsd < 0) {
      losses++;
      grossLossUsd += -trade.netUsd;
    } else {
      flat++;
    }
    grossUsd += trade.grossUsd;
    feesUsd += trade.feesUsd;
    grossFeesUsd += trade.grossFeesUsd;
    rebateUsd += trade.rebateUsd;
    netBeforeRebateUsd += trade.netBeforeRebateUsd;
    netUsd += trade.netUsd;
    sumNetBps += trade.netBps;
    sumNetBeforeBps += trade.netBeforeRebateBps;
    notionalUsd += trade.notionalUsd;
    holds.push(Math.max(0, trade.closedAt - trade.openedAt));
    netList.push(trade.netUsd);

    if (bestTradeUsd === null || trade.netUsd > bestTradeUsd) bestTradeUsd = trade.netUsd;
    if (worstTradeUsd === null || trade.netUsd < worstTradeUsd) worstTradeUsd = trade.netUsd;
    if (bestTradeBps === null || trade.netBps > bestTradeBps) bestTradeBps = trade.netBps;
    if (worstTradeBps === null || trade.netBps < worstTradeBps) worstTradeBps = trade.netBps;

    if (netUsd > peakNet) peakNet = netUsd;
    if (netBeforeRebateUsd > peakBefore) peakBefore = netBeforeRebateUsd;
    const ddNet = netUsd - peakNet;
    const ddBefore = netBeforeRebateUsd - peakBefore;
    if (-ddNet > maxDrawdownUsd) maxDrawdownUsd = -ddNet;
    if (-ddBefore > maxDrawdownBeforeRebateUsd) maxDrawdownBeforeRebateUsd = -ddBefore;

    const rKey = trade.reason || 'unknown';
    const rRow = byReasonMap.get(rKey) ?? { trades: 0, wins: 0, netUsd: 0, netBeforeRebateUsd: 0 };
    rRow.trades++;
    if (trade.netUsd > 0) rRow.wins++;
    rRow.netUsd += trade.netUsd;
    rRow.netBeforeRebateUsd += trade.netBeforeRebateUsd;
    byReasonMap.set(rKey, rRow);

    const prev = merged.length > 0 ? merged[merged.length - 1]! : null;
    if (prev && prev.t === trade.closedAt) {
      prev.cumTrades = i + 1;
      prev.count += 1;
      prev.cumNetUsd = netUsd;
      prev.cumNetBeforeRebateUsd = netBeforeRebateUsd;
      prev.cumGrossUsd = grossUsd;
      prev.cumRebateUsd = rebateUsd;
      prev.drawdownNetUsd = Math.min(prev.drawdownNetUsd, ddNet);
      prev.drawdownBeforeRebateUsd = Math.min(prev.drawdownBeforeRebateUsd, ddBefore);
      prev.deltaNetUsd += trade.netUsd;
      prev.deltaNetBeforeRebateUsd += trade.netBeforeRebateUsd;
      delete prev.pairKey;
      delete prev.side;
      delete prev.reason;
      delete prev.netBps;
      delete prev.estimated;
    } else {
      merged.push({
        t: trade.closedAt,
        cumTrades: i + 1,
        count: 1,
        cumNetUsd: netUsd,
        cumNetBeforeRebateUsd: netBeforeRebateUsd,
        cumGrossUsd: grossUsd,
        cumRebateUsd: rebateUsd,
        drawdownNetUsd: ddNet,
        drawdownBeforeRebateUsd: ddBefore,
        deltaNetUsd: trade.netUsd,
        deltaNetBeforeRebateUsd: trade.netBeforeRebateUsd,
        pairKey: trade.pairKey,
        side: trade.side,
        reason: rKey,
        netBps: trade.netBps,
        estimated: trade.estimated,
      });
    }
  }

  holds.sort((a, b) => a - b);
  netList.sort((a, b) => b - a);
  const top5Sum = netList.slice(0, 5).reduce((sum, v) => sum + v, 0);
  const withoutTop5Usd = n > 0 ? netUsd - top5Sum : 0;
  const medianHoldMs = n > 0 ? holds[n >> 1]! : null;
  const profitFactor = grossLossUsd > 0 ? grossProfitUsd / grossLossUsd : null;

  const byReason: Record<string, ScalpProfitReasonStat> = Object.create(null);
  for (const [k, v] of byReasonMap) byReason[k] = v;

  const summary: ScalpProfitSummary = {
    trades: n,
    wins,
    losses,
    flat,
    winRate: n > 0 ? wins / n : null,
    grossUsd,
    feesUsd,
    grossFeesUsd,
    rebateUsd,
    netBeforeRebateUsd,
    netUsd,
    avgNetUsd: n > 0 ? netUsd / n : null,
    avgNetBps: n > 0 ? sumNetBps / n : null,
    avgNetBeforeRebateBps: n > 0 ? sumNetBeforeBps / n : null,
    grossProfitUsd,
    grossLossUsd,
    profitFactor,
    maxDrawdownUsd,
    maxDrawdownBeforeRebateUsd,
    bestTradeUsd,
    worstTradeUsd,
    bestTradeBps,
    worstTradeBps,
    withoutTop5Usd,
    medianHoldMs,
    notionalUsd,
    truncated,
    byReason,
  };

  const { points, downsampled } = downsampleScalpProfitPoints(merged, maxPoints);
  return { summary, points, downsampled };
}
