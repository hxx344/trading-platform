import Decimal from '../vendor/decimal.mjs';
import type { Order, ShortVenue, Trade, Venue } from './types.ts';

const D = Decimal.clone({ precision: 64 });
type Dec = InstanceType<typeof D>;

const MAX_PAIR_FORWARD_MS = 30_000;
const MAX_PAIR_BACKWARD_MS = 1_000;
const TRUNCATED_TAIL_GUARD_MS = 5_000;
const EXECUTED_AMOUNT_TOLERANCE = new D('0.001');

export type CostUnavailableReason = 'missing-fee' | 'non-usdt-fee' | 'unknown-fee-coin';
export type UnmatchedReason =
  | 'unpaired'
  | 'truncated-boundary'
  | 'non-terminal'
  | 'inconsistent'
  | 'direction-mismatch';

export interface FeeSummary {
  byCoin: Record<string, string>;
  complete: boolean;
  hasNonUsdt: boolean;
  hasUnknownCoin: boolean;
  unknownCoinAmount: string | null;
}

export interface LegExecution {
  key: string;
  venue: Venue;
  side: 'BUY' | 'SELL';
  reduceOnly?: boolean;
  orderId?: string;
  text?: string;
  qty: string;
  notional: string;
  vwap: string;
  at: number;
  earliestAt: number;
  fillCount: number;
  fee: FeeSummary;
  source: 'trades' | 'order';
  incomplete: boolean;
  reason?: UnmatchedReason;
}

export interface PairedExecution {
  id: string;
  action: 'open' | 'close';
  shortVenue: ShortVenue;
  at: number;
  gapMs: number;
  qty: string;
  gatePrice: string;
  shortPrice: string;
  buyNotional: string;
  sellNotional: string;
  spreadBps: string;
  spreadLoss: string;
  spreadPnl: string;
  fee: FeeSummary;
  totalCostUsdt: string | null;
  costUnavailableReason: CostUnavailableReason | null;
  gate: LegExecution;
  short: LegExecution;
}

export interface HistorySummary {
  pairedCount: number;
  pairedQty: string;
  totalSpreadLoss: string | null;
  totalSpreadPnl: string | null;
  weightedSpreadBps: string | null;
  pairedFees: FeeSummary;
  totalCostUsdt: string | null;
  costUnavailableReason: CostUnavailableReason | null;
  unmatchedCount: number;
  truncatedBoundaryCount: number;
  unmatchedFees: FeeSummary;
  allFees: FeeSummary;
  ordersTruncated: boolean;
  tradesTruncated: boolean;
}

export interface HistoryAnalysis {
  pairs: PairedExecution[];
  unmatched: LegExecution[];
  orderFees: ReadonlyMap<string, FeeSummary>;
  summary: HistorySummary;
}

export interface AnalyzeOptions {
  ordersTruncated?: boolean;
  tradesTruncated?: boolean;
}

interface InternalLeg extends LegExecution {
  qtyDec: Dec;
  notionalDec: Dec;
}

function safeDec(value: string | null | undefined): Dec | null {
  if (typeof value !== 'string' || !value) return null;
  try {
    const n = new D(value);
    return n.isFinite() ? n : null;
  } catch {
    return null;
  }
}

function normalizeZero(value: Dec): string {
  return value.isZero() ? '0' : value.toFixed();
}

function sortedCoins(coins: Map<string, Dec>, keepZeroUsdt: boolean): Record<string, string> {
  const keys = [...coins.keys()].sort((a, b) => {
    if (a === 'USDT') return -1;
    if (b === 'USDT') return 1;
    return a.localeCompare(b);
  });
  const out: Record<string, string> = {};
  for (const coin of keys) {
    const amount = coins.get(coin)!;
    if (!amount.isZero() || (coin === 'USDT' && keepZeroUsdt)) {
      out[coin] = normalizeZero(amount);
    }
  }
  return out;
}

function summarizeEntries(entries: ReadonlyArray<{ fee?: string; feeCoin?: string }>): FeeSummary {
  if (!entries.length) {
    return { byCoin: {}, complete: false, hasNonUsdt: false, hasUnknownCoin: false, unknownCoinAmount: null };
  }
  const coins = new Map<string, Dec>();
  let complete = true;
  let hasNonUsdt = false;
  let hasUnknownCoin = false;
  let unknownSum = new D(0);
  let sawUsdt = false;

  for (const entry of entries) {
    const val = safeDec(entry.fee);
    if (!val) {
      complete = false;
      continue;
    }
    const coin = typeof entry.feeCoin === 'string' && entry.feeCoin.trim() ? entry.feeCoin.trim().toUpperCase() : undefined;
    if (coin) {
      if (coin === 'USDT') sawUsdt = true;
      else if (!val.isZero()) hasNonUsdt = true;
      coins.set(coin, (coins.get(coin) ?? new D(0)).plus(val));
    } else if (!val.isZero()) {
      hasUnknownCoin = true;
      unknownSum = unknownSum.plus(val);
    }
  }

  return {
    byCoin: sortedCoins(coins, sawUsdt),
    complete,
    hasNonUsdt,
    hasUnknownCoin,
    unknownCoinAmount: hasUnknownCoin && !unknownSum.isZero() ? normalizeZero(unknownSum) : null,
  };
}

export function combineFeeSummaries(items: readonly FeeSummary[]): FeeSummary {
  if (!items.length) {
    return { byCoin: {}, complete: true, hasNonUsdt: false, hasUnknownCoin: false, unknownCoinAmount: null };
  }
  const coins = new Map<string, Dec>();
  let complete = true;
  let hasNonUsdt = false;
  let hasUnknownCoin = false;
  let unknownSum = new D(0);
  let sawUsdt = false;

  for (const item of items) {
    if (!item.complete) complete = false;
    if (item.hasNonUsdt) hasNonUsdt = true;
    if (item.hasUnknownCoin) hasUnknownCoin = true;
    if (item.unknownCoinAmount !== null) {
      const u = safeDec(item.unknownCoinAmount);
      if (u) unknownSum = unknownSum.plus(u);
    }
    for (const [coin, raw] of Object.entries(item.byCoin)) {
      const val = safeDec(raw);
      if (!val) {
        complete = false;
        continue;
      }
      if (coin === 'USDT') sawUsdt = true;
      else if (!val.isZero()) hasNonUsdt = true;
      coins.set(coin, (coins.get(coin) ?? new D(0)).plus(val));
    }
  }

  return {
    byCoin: sortedCoins(coins, sawUsdt),
    complete,
    hasNonUsdt,
    hasUnknownCoin,
    unknownCoinAmount: hasUnknownCoin && !unknownSum.isZero() ? normalizeZero(unknownSum) : null,
  };
}

function feeUnavailableReason(fee: FeeSummary): CostUnavailableReason | null {
  if (!fee.complete) return 'missing-fee';
  if (fee.hasUnknownCoin) return 'unknown-fee-coin';
  if (fee.hasNonUsdt) return 'non-usdt-fee';
  return null;
}

function trustedOrderNotional(order: Order, filled: Dec, average: Dec): Dec {
  const fallback = filled.mul(average);
  const executed = safeDec(order.executedAmount);
  if (executed && executed.gt(0) && executed.minus(fallback).abs().lte(fallback.mul(EXECUTED_AMOUNT_TOLERANCE))) {
    return executed;
  }
  return fallback;
}

function chooseOrderLegFee(fillsFee: FeeSummary, orderFee: FeeSummary): { fee: FeeSummary; source: 'trades' | 'order' } {
  if (fillsFee.complete && !fillsFee.hasUnknownCoin) return { fee: fillsFee, source: 'trades' };
  if (orderFee.complete && !orderFee.hasUnknownCoin) return { fee: orderFee, source: 'order' };
  if (fillsFee.complete) return { fee: fillsFee, source: 'trades' };
  if (orderFee.complete) return { fee: orderFee, source: 'order' };
  return { fee: fillsFee, source: 'trades' };
}

function sumFills(fills: readonly Trade[]): { qty: Dec; notional: Dec; at: number; earliestAt: number } | null {
  let qty = new D(0);
  let notional = new D(0);
  let at = -Infinity;
  let earliestAt = Infinity;
  for (const fill of fills) {
    const q = safeDec(fill.qty);
    const p = safeDec(fill.price);
    if (!q || !p || q.lte(0) || p.lte(0)) return null;
    qty = qty.plus(q);
    notional = notional.plus(q.mul(p));
    if (fill.at > at) at = fill.at;
    if (fill.at < earliestAt) earliestAt = fill.at;
  }
  return qty.gt(0) ? { qty, notional, at, earliestAt } : null;
}

function toPublicLeg(leg: InternalLeg, reason?: UnmatchedReason): LegExecution {
  const { qtyDec: _q, notionalDec: _n, ...pub } = leg;
  return reason !== undefined ? { ...pub, reason } : pub;
}

function pairPenalty(gate: InternalLeg, short: InternalLeg): number | null {
  if (!gate.qtyDec.eq(short.qtyDec)) return null;
  const delta = short.at - gate.at;
  if (delta < -MAX_PAIR_BACKWARD_MS || delta > MAX_PAIR_FORWARD_MS) return null;
  return delta >= 0 ? delta : Math.abs(delta) * 4 + 1000;
}

function matchSameQty(
  action: 'open' | 'close',
  gateLegs: InternalLeg[],
  shortLegs: InternalLeg[],
): { pairs: PairedExecution[]; unmatched: LegExecution[] } {
  if (!gateLegs.length) return { pairs: [], unmatched: shortLegs.map(leg => toPublicLeg(leg, 'unpaired')) };
  if (!shortLegs.length) return { pairs: [], unmatched: gateLegs.map(leg => toPublicLeg(leg, 'unpaired')) };
  const gates = [...gateLegs].sort((a, b) => a.at - b.at || a.key.localeCompare(b.key));
  const shorts = [...shortLegs].sort((a, b) => a.at - b.at || a.key.localeCompare(b.key));
  const n = gates.length;
  const m = shorts.length;

  const count: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  const cost: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  // 1 = skip gate[i-1], 2 = skip short[j-1], 3 = match (i-1, j-1)
  const choice: Uint8Array[] = Array.from({ length: n + 1 }, () => new Uint8Array(m + 1));

  for (let i = 1; i <= n; i++) choice[i][0] = 1;
  for (let j = 1; j <= m; j++) choice[0][j] = 2;

  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      let bestCount = count[i - 1][j];
      let bestCost = cost[i - 1][j];
      let bestChoice = 1;

      if (count[i][j - 1] > bestCount || (count[i][j - 1] === bestCount && cost[i][j - 1] < bestCost)) {
        bestCount = count[i][j - 1];
        bestCost = cost[i][j - 1];
        bestChoice = 2;
      }

      const penalty = pairPenalty(gates[i - 1], shorts[j - 1]);
      if (penalty !== null) {
        const candCount = count[i - 1][j - 1] + 1;
        const candCost = cost[i - 1][j - 1] + penalty;
        if (candCount > bestCount || (candCount === bestCount && candCost < bestCost)) {
          bestCount = candCount;
          bestCost = candCost;
          bestChoice = 3;
        }
      }

      count[i][j] = bestCount;
      cost[i][j] = bestCost;
      choice[i][j] = bestChoice;
    }
  }

  const matchedGate = new Set<number>();
  const matchedShort = new Set<number>();
  const matchedPairs: Array<[InternalLeg, InternalLeg]> = [];

  let i = n;
  let j = m;
  while (i > 0 && j > 0) {
    const c = choice[i][j];
    if (c === 3) {
      matchedGate.add(i - 1);
      matchedShort.add(j - 1);
      matchedPairs.push([gates[i - 1], shorts[j - 1]]);
      i--;
      j--;
    } else if (c === 1) {
      i--;
    } else {
      j--;
    }
  }

  const pairs: PairedExecution[] = matchedPairs.map(([gate, short]) => {
    const buy = action === 'open' ? gate.notionalDec : short.notionalDec;
    const sell = action === 'open' ? short.notionalDec : gate.notionalDec;
    const spreadLossDec = buy.minus(sell);
    const spreadPnlDec = sell.minus(buy);
    const spreadBpsDec = spreadPnlDec.div(buy).mul(10_000).toDecimalPlaces(8);
    const fee = combineFeeSummaries([gate.fee, short.fee]);
    const reason = feeUnavailableReason(fee);
    const totalCostUsdt = reason === null
      ? normalizeZero(spreadLossDec.plus(fee.byCoin.USDT ?? '0'))
      : null;

    return {
      id: `${action}:${gate.key}:${short.key}`,
      action,
      shortVenue: short.venue as ShortVenue,
      at: Math.max(gate.at, short.at),
      gapMs: short.at - gate.at,
      qty: gate.qty,
      gatePrice: gate.vwap,
      shortPrice: short.vwap,
      buyNotional: normalizeZero(buy),
      sellNotional: normalizeZero(sell),
      spreadBps: normalizeZero(spreadBpsDec),
      spreadLoss: normalizeZero(spreadLossDec),
      spreadPnl: normalizeZero(spreadPnlDec),
      fee,
      totalCostUsdt,
      costUnavailableReason: reason,
      gate: toPublicLeg(gate),
      short: toPublicLeg(short),
    };
  });

  const unmatched: LegExecution[] = [];
  for (let idx = 0; idx < n; idx++) {
    if (!matchedGate.has(idx)) unmatched.push(toPublicLeg(gates[idx], 'unpaired'));
  }
  for (let idx = 0; idx < m; idx++) {
    if (!matchedShort.has(idx)) unmatched.push(toPublicLeg(shorts[idx], 'unpaired'));
  }

  return { pairs, unmatched };
}

function matchAction(
  action: 'open' | 'close',
  gateLegs: InternalLeg[],
  shortLegs: InternalLeg[],
): { pairs: PairedExecution[]; unmatched: LegExecution[] } {
  const buckets = new Map<string, { gates: InternalLeg[]; shorts: InternalLeg[] }>();
  for (const leg of gateLegs) {
    const bucket = buckets.get(leg.qty) ?? { gates: [], shorts: [] };
    bucket.gates.push(leg);
    buckets.set(leg.qty, bucket);
  }
  for (const leg of shortLegs) {
    const bucket = buckets.get(leg.qty) ?? { gates: [], shorts: [] };
    bucket.shorts.push(leg);
    buckets.set(leg.qty, bucket);
  }
  const pairs: PairedExecution[] = [];
  const unmatched: LegExecution[] = [];
  for (const { gates, shorts } of buckets.values()) {
    const res = matchSameQty(action, gates, shorts);
    pairs.push(...res.pairs);
    unmatched.push(...res.unmatched);
  }
  return { pairs, unmatched };
}

export function analyzeCrossExHistory(
  orders: readonly Order[],
  trades: readonly Trade[],
  opts: AnalyzeOptions = {},
): HistoryAnalysis {
  const ordersTruncated = Boolean(opts.ordersTruncated);
  const tradesTruncated = Boolean(opts.tradesTruncated);

  const uniqueOrders: Order[] = [];
  const seenOrderIds = new Set<string>();
  for (const order of orders) {
    if (seenOrderIds.has(order.id)) continue;
    seenOrderIds.add(order.id);
    uniqueOrders.push(order);
  }

  const uniqueTrades: Trade[] = [];
  const seenTradeIds = new Set<string>();
  for (const trade of trades) {
    if (seenTradeIds.has(trade.id)) continue;
    seenTradeIds.add(trade.id);
    uniqueTrades.push(trade);
  }

  const orderById = new Map<string, Order>();
  const orderByVenueTextSide = new Map<string, Order | 'ambiguous'>();
  for (const order of uniqueOrders) {
    orderById.set(order.id, order);
    const filled = safeDec(order.filled);
    if (order.text && filled && filled.gt(0)) {
      const k = `${order.venue}:${order.text}:${order.side}`;
      orderByVenueTextSide.set(k, orderByVenueTextSide.has(k) ? 'ambiguous' : order);
    }
  }

  const orderFills = new Map<string, Trade[]>();
  const orderInconsistent = new Set<string>();
  const orphanGroups = new Map<string, Trade[]>();

  for (const trade of uniqueTrades) {
    if (trade.orderId && orderById.has(trade.orderId)) {
      const order = orderById.get(trade.orderId)!;
      const list = orderFills.get(order.id) ?? [];
      list.push(trade);
      orderFills.set(order.id, list);
      const filled = safeDec(order.filled);
      if (order.venue !== trade.venue || order.side !== trade.side || !filled || filled.lte(0)) {
        orderInconsistent.add(order.id);
      }
      continue;
    }
    if (!trade.orderId && trade.text) {
      const match = orderByVenueTextSide.get(`${trade.venue}:${trade.text}:${trade.side}`);
      if (match && match !== 'ambiguous') {
        const list = orderFills.get(match.id) ?? [];
        list.push(trade);
        orderFills.set(match.id, list);
        continue;
      }
    }
    const orphanKey = trade.orderId
      ? `${trade.venue}:oid:${trade.orderId}`
      : trade.text
        ? `${trade.venue}:txt:${trade.text}`
        : `${trade.venue}:tid:${trade.id}`;
    const list = orphanGroups.get(orphanKey) ?? [];
    list.push(trade);
    orphanGroups.set(orphanKey, list);
  }

  const minKoruTradeAt = uniqueTrades.length
    ? uniqueTrades.reduce((min, trade) => Math.min(min, trade.at), Infinity)
    : null;

  const legs: InternalLeg[] = [];
  const orderFees = new Map<string, FeeSummary>();

  for (const order of uniqueOrders) {
    const filled = safeDec(order.filled);
    const fills = orderFills.get(order.id) ?? [];
    if (!filled || filled.lte(0)) {
      if (fills.length > 0) {
        const summed = sumFills(fills);
        const rawFee = { ...summarizeEntries(fills), complete: false };
        if (summed) {
          legs.push({
            key: `ord:${order.id}`,
            venue: fills[0].venue,
            side: fills[0].side,
            reduceOnly: order.reduceOnly,
            orderId: order.id,
            text: order.text || undefined,
            qty: normalizeZero(summed.qty),
            notional: normalizeZero(summed.notional),
            vwap: normalizeZero(summed.notional.div(summed.qty).toDecimalPlaces(12)),
            at: summed.at,
            earliestAt: summed.earliestAt,
            fillCount: fills.length,
            fee: rawFee,
            source: 'trades',
            incomplete: true,
            reason: 'inconsistent',
            qtyDec: summed.qty,
            notionalDec: summed.notional,
          });
        }
      }
      continue;
    }

    const orderFee = summarizeEntries([{ fee: order.fee, feeCoin: order.feeCoin }]);
    const average = safeDec(order.average);

    if (orderInconsistent.has(order.id)) {
      const summed = fills.length ? sumFills(fills) : null;
      const notional = average && average.gt(0)
        ? trustedOrderNotional(order, filled, average)
        : summed?.notional ?? new D(0);
      const vwap = average && average.gt(0)
        ? average
        : summed ? summed.notional.div(summed.qty) : new D(0);
      legs.push({
        key: `ord:${order.id}`,
        venue: order.venue,
        side: order.side,
        reduceOnly: order.reduceOnly,
        orderId: order.id,
        text: order.text || undefined,
        qty: normalizeZero(filled),
        notional: normalizeZero(notional),
        vwap: normalizeZero(vwap.toDecimalPlaces(12)),
        at: order.at,
        earliestAt: summed ? Math.min(order.at, summed.earliestAt) : order.at,
        fillCount: fills.length,
        fee: { ...orderFee, complete: false },
        source: 'order',
        incomplete: true,
        reason: 'inconsistent',
        qtyDec: filled,
        notionalDec: notional,
      });
      continue;
    }

    if (fills.length > 0) {
      const summed = sumFills(fills);
      if (!summed || summed.qty.gt(filled)) {
        const notional = average && average.gt(0)
          ? trustedOrderNotional(order, filled, average)
          : summed?.notional ?? new D(0);
        const vwap = average && average.gt(0)
          ? average
          : summed ? summed.notional.div(summed.qty) : new D(0);
        legs.push({
          key: `ord:${order.id}`,
          venue: order.venue,
          side: order.side,
          reduceOnly: order.reduceOnly,
          orderId: order.id,
          text: order.text || undefined,
          qty: normalizeZero(filled),
          notional: normalizeZero(notional),
          vwap: normalizeZero(vwap.toDecimalPlaces(12)),
          at: order.at,
          earliestAt: summed ? summed.earliestAt : order.at,
          fillCount: fills.length,
          fee: { ...orderFee, complete: false },
          source: 'order',
          incomplete: true,
          reason: 'inconsistent',
          qtyDec: filled,
          notionalDec: notional,
        });
        continue;
      }

      if (summed.qty.eq(filled)) {
        const fillsFee = summarizeEntries(fills);
        const chosen = chooseOrderLegFee(fillsFee, orderFee);
        orderFees.set(order.id, chosen.fee);
        legs.push({
          key: `ord:${order.id}`,
          venue: order.venue,
          side: order.side,
          reduceOnly: order.reduceOnly,
          orderId: order.id,
          text: order.text || undefined,
          qty: normalizeZero(filled),
          notional: normalizeZero(summed.notional),
          vwap: normalizeZero(summed.notional.div(filled).toDecimalPlaces(12)),
          at: summed.at,
          earliestAt: summed.earliestAt,
          fillCount: fills.length,
          fee: chosen.fee,
          source: chosen.source,
          incomplete: !order.terminal,
          ...(order.terminal ? {} : { reason: 'non-terminal' as const }),
          qtyDec: filled,
          notionalDec: summed.notional,
        });
        continue;
      }

      // Trade window truncated for this order (summed.qty < filled): fall back to order totals only.
      orderFees.set(order.id, orderFee);
      if (order.terminal && average && average.gt(0)) {
        const notional = trustedOrderNotional(order, filled, average);
        legs.push({
          key: `ord:${order.id}`,
          venue: order.venue,
          side: order.side,
          reduceOnly: order.reduceOnly,
          orderId: order.id,
          text: order.text || undefined,
          qty: normalizeZero(filled),
          notional: normalizeZero(notional),
          vwap: normalizeZero(average.toDecimalPlaces(12)),
          at: order.at,
          earliestAt: order.at,
          fillCount: fills.length,
          fee: orderFee,
          source: 'order',
          incomplete: false,
          qtyDec: filled,
          notionalDec: notional,
        });
      } else {
        const notional = average && average.gt(0) ? trustedOrderNotional(order, filled, average) : summed.notional;
        const vwap = average && average.gt(0) ? average : summed.notional.div(summed.qty);
        legs.push({
          key: `ord:${order.id}`,
          venue: order.venue,
          side: order.side,
          reduceOnly: order.reduceOnly,
          orderId: order.id,
          text: order.text || undefined,
          qty: normalizeZero(filled),
          notional: normalizeZero(notional),
          vwap: normalizeZero(vwap.toDecimalPlaces(12)),
          at: order.at,
          earliestAt: summed.earliestAt,
          fillCount: fills.length,
          fee: { ...orderFee, complete: false },
          source: 'order',
          incomplete: true,
          reason: 'non-terminal',
          qtyDec: filled,
          notionalDec: notional,
        });
      }
      continue;
    }

    // Order has fills on exchange (filled > 0) but no matching trades in the current 100-trade window.
    orderFees.set(order.id, orderFee);
    if (order.terminal && average && average.gt(0)) {
      const notional = trustedOrderNotional(order, filled, average);
      legs.push({
        key: `ord:${order.id}`,
        venue: order.venue,
        side: order.side,
        reduceOnly: order.reduceOnly,
        orderId: order.id,
        text: order.text || undefined,
        qty: normalizeZero(filled),
        notional: normalizeZero(notional),
        vwap: normalizeZero(average.toDecimalPlaces(12)),
        at: order.at,
        earliestAt: order.at,
        fillCount: 0,
        fee: orderFee,
        source: 'order',
        incomplete: false,
        qtyDec: filled,
        notionalDec: notional,
      });
    } else {
      const notional = average && average.gt(0) ? trustedOrderNotional(order, filled, average) : new D(0);
      const vwap = average && average.gt(0) ? average : new D(0);
      legs.push({
        key: `ord:${order.id}`,
        venue: order.venue,
        side: order.side,
        reduceOnly: order.reduceOnly,
        orderId: order.id,
        text: order.text || undefined,
        qty: normalizeZero(filled),
        notional: normalizeZero(notional),
        vwap: normalizeZero(vwap.toDecimalPlaces(12)),
        at: order.at,
        earliestAt: order.at,
        fillCount: 0,
        fee: { ...orderFee, complete: false },
        source: 'order',
        incomplete: true,
        reason: 'non-terminal',
        qtyDec: filled,
        notionalDec: notional,
      });
    }
  }

  for (const [key, fills] of orphanGroups) {
    const first = fills[0];
    const uniform = fills.every(f => f.venue === first.venue && f.side === first.side);
    const summed = sumFills(fills);
    if (!summed) continue;
    const rawFee = summarizeEntries(fills);
    const truncatedBoundary = Boolean(
      tradesTruncated && minKoruTradeAt !== null && summed.earliestAt <= minKoruTradeAt + TRUNCATED_TAIL_GUARD_MS,
    );
    const incomplete = !uniform || truncatedBoundary;
    const reason: UnmatchedReason | undefined = !uniform
      ? 'inconsistent'
      : truncatedBoundary
        ? 'truncated-boundary'
        : undefined;
    legs.push({
      key: `trd:${key}`,
      venue: first.venue,
      side: first.side,
      orderId: first.orderId,
      text: first.text,
      qty: normalizeZero(summed.qty),
      notional: normalizeZero(summed.notional),
      vwap: normalizeZero(summed.notional.div(summed.qty).toDecimalPlaces(12)),
      at: summed.at,
      earliestAt: summed.earliestAt,
      fillCount: fills.length,
      fee: !uniform ? { ...rawFee, complete: false } : rawFee,
      source: 'trades',
      incomplete,
      ...(reason ? { reason } : {}),
      qtyDec: summed.qty,
      notionalDec: summed.notional,
    });
  }

  const openGate: InternalLeg[] = [];
  const openShort: InternalLeg[] = [];
  const closeGate: InternalLeg[] = [];
  const closeShort: InternalLeg[] = [];
  const unmatched: LegExecution[] = [];

  for (const leg of legs) {
    if (leg.incomplete) {
      unmatched.push(toPublicLeg(leg));
      continue;
    }
    if (leg.venue === 'GATE') {
      if (leg.side === 'BUY' && leg.reduceOnly !== true) openGate.push(leg);
      else if (leg.side === 'SELL' && leg.reduceOnly !== false) closeGate.push(leg);
      else unmatched.push(toPublicLeg(leg, 'direction-mismatch'));
    } else {
      if (leg.side === 'SELL' && leg.reduceOnly !== true) openShort.push(leg);
      else if (leg.side === 'BUY' && leg.reduceOnly !== false) closeShort.push(leg);
      else unmatched.push(toPublicLeg(leg, 'direction-mismatch'));
    }
  }

  const openResult = matchAction('open', openGate, openShort);
  const closeResult = matchAction('close', closeGate, closeShort);

  const pairs = [...openResult.pairs, ...closeResult.pairs].sort((a, b) => b.at - a.at || a.id.localeCompare(b.id));
  const allUnmatched = [...unmatched, ...openResult.unmatched, ...closeResult.unmatched].sort(
    (a, b) => b.at - a.at || a.key.localeCompare(b.key),
  );

  let pairedQty = new D(0);
  let totalBuy = new D(0);
  let totalSell = new D(0);
  let totalSpreadLossDec = new D(0);

  for (const pair of pairs) {
    pairedQty = pairedQty.plus(pair.qty);
    totalBuy = totalBuy.plus(pair.buyNotional);
    totalSell = totalSell.plus(pair.sellNotional);
    totalSpreadLossDec = totalSpreadLossDec.plus(pair.spreadLoss);
  }

  const pairedFees = combineFeeSummaries(pairs.map(p => p.fee));
  const unmatchedFees = combineFeeSummaries(allUnmatched.map(u => u.fee));
  const allFees = combineFeeSummaries([...pairs.map(p => p.fee), ...allUnmatched.map(u => u.fee)]);
  const costReason = pairs.length ? feeUnavailableReason(pairedFees) : null;
  const totalCostUsdt = pairs.length && costReason === null
    ? normalizeZero(totalSpreadLossDec.plus(pairedFees.byCoin.USDT ?? '0'))
    : null;
  const weightedSpreadBps = pairs.length && totalBuy.gt(0)
    ? normalizeZero(totalSell.minus(totalBuy).div(totalBuy).mul(10_000).toDecimalPlaces(8))
    : null;

  return {
    pairs,
    unmatched: allUnmatched,
    orderFees,
    summary: {
      pairedCount: pairs.length,
      pairedQty: normalizeZero(pairedQty),
      totalSpreadLoss: pairs.length ? normalizeZero(totalSpreadLossDec) : null,
      totalSpreadPnl: pairs.length ? normalizeZero(totalSpreadLossDec.negated()) : null,
      weightedSpreadBps,
      pairedFees,
      totalCostUsdt,
      costUnavailableReason: costReason,
      unmatchedCount: allUnmatched.length,
      truncatedBoundaryCount: allUnmatched.filter(u => u.reason === 'truncated-boundary').length,
      unmatchedFees,
      allFees,
      ordersTruncated,
      tradesTruncated,
    },
  };
}
