import Decimal from '../vendor/decimal.mjs';
import { baseCoinOf, intentSymbol, quoteCoinOf } from './pair.ts';
import { incremental, iocBatch, isMarketOrder, isMarketOrderVenue, makerBatch, type MakerMode, type Order, type OrderType, type Trade, type Venue } from './types.ts';

const D = Decimal.clone({ precision: 64 });
type Dec = InstanceType<typeof D>;

const MAX_PAIR_FORWARD_MS = 30_000;
const MAX_PAIR_BACKWARD_MS = 1_000;
const TRUNCATED_TAIL_GUARD_MS = 5_000;
const ORPHAN_TEXT_SPLIT_MS = 60_000;
const EXECUTED_AMOUNT_TOLERANCE = new D('0.001');
const fokReference = /^koru-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

export type CostUnavailableReason = 'missing-fee' | 'non-usdt-fee' | 'unknown-fee-coin' | 'non-usdt-quote';
export type UnmatchedReason =
  | 'unpaired'
  | 'balance'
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
  symbol?: string;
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
  mode?: MakerMode | 'fok';
  fokRepair?: 'full' | 'partial';
  hedgeOrderType?: OrderType;
  quoteCoin?: string;
  id: string;
  action: 'open' | 'close';
  shortVenue: Venue;
  baseCoin?: string;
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
  pairedQty: string | null;
  pairedBase?: string;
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
  repairBatches?: Readonly<Record<string, string>>;
  makerJob?: boolean;
  ordersTruncated?: boolean;
  tradesTruncated?: boolean;
  truncatedTailByVenue?: Partial<Record<Venue, number>>;
  truncatedTailBySymbol?: Readonly<Record<string, number>>;
  openOrders?: readonly Order[];
}

interface InternalLeg extends LegExecution {
  qtyDec: Dec;
  notionalDec: Dec;
  resolvedSymbol?: string;
  baseCoin?: string | null;
  quoteCoin?: string | null;
}

function safeRecordSymbol(record: Pick<Order | Trade, 'venue' | 'symbol'>): string | undefined {
  try {
    return intentSymbol(record);
  } catch {
    return record.symbol;
  }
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
      coins.set(coin, (coins.get(coin) ?? new D(0)).plus(val));
    } else if (!val.isZero()) {
      hasUnknownCoin = true;
      unknownSum = unknownSum.plus(val);
    }
  }

  const byCoin = sortedCoins(coins, sawUsdt);
  const hasNonUsdt = Object.keys(byCoin).some(c => c !== 'USDT');
  return {
    byCoin,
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
  if (items.length === 2) {
    const a = items[0]!;
    const b = items[1]!;
    if (!a.hasUnknownCoin && !b.hasUnknownCoin && !a.hasNonUsdt && !b.hasNonUsdt) {
      const ua = a.byCoin.USDT;
      const ub = b.byCoin.USDT;
      if (ua === undefined && ub === undefined) {
        return { byCoin: {}, complete: a.complete && b.complete, hasNonUsdt: false, hasUnknownCoin: false, unknownCoinAmount: null };
      }
      if (ua !== undefined && ub === undefined) {
        return { byCoin: { USDT: ua }, complete: a.complete && b.complete, hasNonUsdt: false, hasUnknownCoin: false, unknownCoinAmount: null };
      }
      if (ua === undefined && ub !== undefined) {
        return { byCoin: { USDT: ub }, complete: a.complete && b.complete, hasNonUsdt: false, hasUnknownCoin: false, unknownCoinAmount: null };
      }
    }
  }
  const coins = new Map<string, Dec>();
  let complete = true;
  let hasUnknownCoin = false;
  let unknownSum = new D(0);
  let sawUsdt = false;

  for (const item of items) {
    if (!item.complete) complete = false;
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
      coins.set(coin, (coins.get(coin) ?? new D(0)).plus(val));
    }
  }

  const byCoin = sortedCoins(coins, sawUsdt);
  const hasNonUsdt = Object.keys(byCoin).some(c => c !== 'USDT');
  return {
    byCoin,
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

function trustedOrderEconomics(order: Order, filled: Dec, average: Dec): { notional: Dec; vwap: Dec } {
  const fallback = filled.mul(average);
  const executed = safeDec(order.executedAmount);
  if (executed && executed.gt(0) && executed.minus(fallback).abs().lte(fallback.mul(EXECUTED_AMOUNT_TOLERANCE))) {
    return { notional: executed, vwap: executed.div(filled) };
  }
  return { notional: fallback, vwap: average };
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
  const { qtyDec: _q, notionalDec: _n, resolvedSymbol: _rs, baseCoin: _b, quoteCoin: _qc, ...pub } = leg;
  return reason !== undefined ? { ...pub, reason } : pub;
}

function pairPenalty(gate: InternalLeg, short: InternalLeg): number | null {
  if (gate.qty !== short.qty && !gate.qtyDec.eq(short.qtyDec)) return null;
  const delta = short.at - gate.at;
  if (delta < -MAX_PAIR_BACKWARD_MS || delta > MAX_PAIR_FORWARD_MS) return null;
  return delta >= 0 ? delta : Math.abs(delta) * 4 + 1000;
}

function buildPairedExecution(
  action: 'open' | 'close',
  gate: InternalLeg,
  short: InternalLeg,
  linked?: MakerMode | 'fok',
  hedgeOrderType?: OrderType,
): PairedExecution {
  const buy = action === 'open' ? gate.notionalDec : short.notionalDec;
  const sell = action === 'open' ? short.notionalDec : gate.notionalDec;
  const spreadLossDec = buy.minus(sell);
  const spreadPnlDec = sell.minus(buy);
  const spreadBpsDec = spreadPnlDec.div(buy).mul(10_000).toDecimalPlaces(8);
  const fee = combineFeeSummaries([gate.fee, short.fee]);
  const quoteCoin = gate.quoteCoin ?? short.quoteCoin ?? 'USDT';
  const nonUsdtQuote = quoteCoin !== 'USDT';
  const feeReason = feeUnavailableReason(fee);
  const reason: CostUnavailableReason | null = nonUsdtQuote ? 'non-usdt-quote' : feeReason;
  const totalCostUsdt = !nonUsdtQuote && reason === null
    ? normalizeZero(spreadLossDec.plus(fee.byCoin.USDT ?? '0'))
    : null;

  // Label only the module's own FOK references. Other historical time matches
  // need not come from this execution mode.
  const mode = linked ?? (fokReference.test(gate.text ?? '') && fokReference.test(short.text ?? '') ? 'fok' : undefined);
  return {
    ...(mode ? { mode } : {}),
    ...(hedgeOrderType ? { hedgeOrderType } : {}),
    ...(nonUsdtQuote ? { quoteCoin } : {}),
    id: `${action}:${gate.key}:${short.key}`,
    action,
    shortVenue: short.venue,
    ...(gate.baseCoin && gate.baseCoin !== 'KORU' ? { baseCoin: gate.baseCoin } : {}),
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
}

function matchComponentBanded(
  action: 'open' | 'close',
  gates: readonly InternalLeg[],
  shorts: readonly InternalLeg[],
  pairsOut: PairedExecution[],
  unmatchedOut: LegExecution[],
): void {
  const n = gates.length;
  const m = shorts.length;
  if (n === 0) {
    for (let j = 0; j < m; j++) unmatchedOut.push(toPublicLeg(shorts[j]!, 'unpaired'));
    return;
  }
  if (m === 0) {
    for (let i = 0; i < n; i++) unmatchedOut.push(toPublicLeg(gates[i]!, 'unpaired'));
    return;
  }
  if (n === 1 && m === 1) {
    if (pairPenalty(gates[0]!, shorts[0]!) !== null) {
      pairsOut.push(buildPairedExecution(action, gates[0]!, shorts[0]!));
    } else {
      unmatchedOut.push(toPublicLeg(gates[0]!, 'unpaired'), toPublicLeg(shorts[0]!, 'unpaired'));
    }
    return;
  }

  // Monotonic time-window banded DP over [loJ[i], hiJ[i]] (1-based j indices).
  const loJ = new Int32Array(n + 1);
  const hiJ = new Int32Array(n + 1);
  const prefixEndCount = new Int32Array(n + 1);
  const prefixEndCost = new Float64Array(n + 1);
  const bandCounts: Array<Int32Array | null> = new Array(n + 1).fill(null);
  const bandCosts: Array<Float64Array | null> = new Array(n + 1).fill(null);
  const bandChoices: Array<Uint8Array | null> = new Array(n + 1).fill(null);

  let curLo = 1;
  let curHi = 0;
  for (let i = 1; i <= n; i++) {
    const gAt = gates[i - 1]!.at;
    const minS = gAt - MAX_PAIR_BACKWARD_MS;
    const maxS = gAt + MAX_PAIR_FORWARD_MS;
    while (curLo <= m && shorts[curLo - 1]!.at < minS) curLo++;
    if (curHi < curLo - 1) curHi = curLo - 1;
    while (curHi + 1 <= m && shorts[curHi]!.at <= maxS) curHi++;
    loJ[i] = curLo;
    hiJ[i] = curHi;
  }

  const getCountCost = (r: number, col: number): [number, number] => {
    if (r <= 0 || col <= 0 || loJ[1]! > col) return [0, 0];
    let k = r;
    if (loJ[k]! > col) {
      let lo = 1;
      let hi = r - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >>> 1;
        if (loJ[mid]! <= col) lo = mid;
        else hi = mid - 1;
      }
      k = lo;
    }
    const rowLo = loJ[k]!;
    const rowHi = hiJ[k]!;
    if (col <= rowHi) {
      const idx = col - rowLo;
      return [bandCounts[k]![idx]!, bandCosts[k]![idx]!];
    }
    return [prefixEndCount[k]!, prefixEndCost[k]!];
  };

  for (let i = 1; i <= n; i++) {
    const startJ = loJ[i]!;
    const endJ = hiJ[i]!;
    if (startJ > endJ) {
      prefixEndCount[i] = prefixEndCount[i - 1]!;
      prefixEndCost[i] = prefixEndCost[i - 1]!;
      continue;
    }
    const width = endJ - startJ + 1;
    const rCount = new Int32Array(width);
    const rCost = new Float64Array(width);
    const rChoice = new Uint8Array(width);
    bandCounts[i] = rCount;
    bandCosts[i] = rCost;
    bandChoices[i] = rChoice;

    let [leftCount, leftCost] = getCountCost(i - 1, startJ - 1);
    const gateLeg = gates[i - 1]!;
    for (let j = startJ; j <= endJ; j++) {
      const idx = j - startJ;
      const [upCount, upCost] = getCountCost(i - 1, j);
      let bestCount = upCount;
      let bestCost = upCost;
      let bestChoice = 1;

      if (leftCount > bestCount || (leftCount === bestCount && leftCost < bestCost)) {
        bestCount = leftCount;
        bestCost = leftCost;
        bestChoice = 2;
      }

      const penalty = pairPenalty(gateLeg, shorts[j - 1]!);
      if (penalty !== null) {
        const [diagCount, diagCost] = getCountCost(i - 1, j - 1);
        const candCount = diagCount + 1;
        const candCost = diagCost + penalty;
        if (candCount > bestCount || (candCount === bestCount && candCost < bestCost)) {
          bestCount = candCount;
          bestCost = candCost;
          bestChoice = 3;
        }
      }

      rCount[idx] = bestCount;
      rCost[idx] = bestCost;
      rChoice[idx] = bestChoice;
      leftCount = bestCount;
      leftCost = bestCost;
    }

    const prevEndCount = prefixEndCount[i - 1]!;
    const prevEndCost = prefixEndCost[i - 1]!;
    const lastCount = rCount[width - 1]!;
    const lastCost = rCost[width - 1]!;
    if (lastCount > prevEndCount || (lastCount === prevEndCount && lastCost < prevEndCost)) {
      prefixEndCount[i] = lastCount;
      prefixEndCost[i] = lastCost;
    } else {
      prefixEndCount[i] = prevEndCount;
      prefixEndCost[i] = prevEndCost;
    }
  }

  const matchedGate = new Uint8Array(n);
  const matchedShort = new Uint8Array(m);
  let i = n;
  let j = m;
  while (i > 0 && j > 0) {
    const startJ = loJ[i]!;
    const endJ = hiJ[i]!;
    if (j < startJ) {
      i--;
    } else if (j > endJ) {
      const [c1, cost1] = getCountCost(i - 1, j);
      const [c2, cost2] = getCountCost(i, j - 1);
      if (c2 > c1 || (c2 === c1 && cost2 < cost1)) j--;
      else i--;
    } else {
      const c = bandChoices[i]![j - startJ]!;
      if (c === 3) {
        matchedGate[i - 1] = 1;
        matchedShort[j - 1] = 1;
        pairsOut.push(buildPairedExecution(action, gates[i - 1]!, shorts[j - 1]!));
        i--;
        j--;
      } else if (c === 1) {
        i--;
      } else {
        j--;
      }
    }
  }

  for (let idx = 0; idx < n; idx++) {
    if (!matchedGate[idx]) unmatchedOut.push(toPublicLeg(gates[idx]!, 'unpaired'));
  }
  for (let idx = 0; idx < m; idx++) {
    if (!matchedShort[idx]) unmatchedOut.push(toPublicLeg(shorts[idx]!, 'unpaired'));
  }
}

function matchSameQty(
  action: 'open' | 'close',
  gateLegs: InternalLeg[],
  shortLegs: InternalLeg[],
  linked?: MakerMode | 'fok',
  hedgeOrderType?: OrderType,
): { pairs: PairedExecution[]; unmatched: LegExecution[] } {
  if (!gateLegs.length) return { pairs: [], unmatched: shortLegs.map(leg => toPublicLeg(leg, 'unpaired')) };
  if (!shortLegs.length) return { pairs: [], unmatched: gateLegs.map(leg => toPublicLeg(leg, 'unpaired')) };
  if (linked && gateLegs.length === 1 && shortLegs.length === 1) {
    return { pairs: [buildPairedExecution(action, gateLegs[0]!, shortLegs[0]!, linked, hedgeOrderType)], unmatched: [] };
  }
  const gates = gateLegs.length > 1
    ? [...gateLegs].sort((a, b) => a.at - b.at || a.key.localeCompare(b.key))
    : gateLegs;
  const shorts = shortLegs.length > 1
    ? [...shortLegs].sort((a, b) => a.at - b.at || a.key.localeCompare(b.key))
    : shortLegs;

  if (linked) {
    const k = Math.min(gates.length, shorts.length);
    const pairs: PairedExecution[] = [];
    for (let idx = k - 1; idx >= 0; idx--) {
      pairs.push(buildPairedExecution(action, gates[idx]!, shorts[idx]!, linked, hedgeOrderType));
    }
    const unmatched: LegExecution[] = [];
    for (let idx = k; idx < gates.length; idx++) unmatched.push(toPublicLeg(gates[idx]!, 'unpaired'));
    for (let idx = k; idx < shorts.length; idx++) unmatched.push(toPublicLeg(shorts[idx]!, 'unpaired'));
    return { pairs, unmatched };
  }

  // Partition sorted timelines into disconnected components with zero cross-window edges, then solve each via banded DP.
  const n = gates.length;
  const m = shorts.length;
  const pairs: PairedExecution[] = [];
  const unmatched: LegExecution[] = [];
  let gStart = 0;
  let sStart = 0;
  let gIdx = 0;
  let sIdx = 0;
  while (gIdx < n || sIdx < m) {
    if (gIdx < n && (sIdx >= m || gates[gIdx]!.at <= shorts[sIdx]!.at)) {
      gIdx++;
    } else {
      sIdx++;
    }
    const maxG = gIdx > gStart ? gates[gIdx - 1]!.at : -Infinity;
    const maxS = sIdx > sStart ? shorts[sIdx - 1]!.at : -Infinity;
    const noFutureShortMatchesPastGate = gIdx === gStart || sIdx >= m || shorts[sIdx]!.at > maxG + MAX_PAIR_FORWARD_MS;
    const noFutureGateMatchesPastShort = sIdx === sStart || gIdx >= n || gates[gIdx]!.at > maxS + MAX_PAIR_BACKWARD_MS;
    if (noFutureShortMatchesPastGate && noFutureGateMatchesPastShort) {
      matchComponentBanded(action, gates.slice(gStart, gIdx), shorts.slice(sStart, sIdx), pairs, unmatched);
      gStart = gIdx;
      sStart = sIdx;
    }
  }
  if (gStart < n || sStart < m) {
    matchComponentBanded(action, gates.slice(gStart, n), shorts.slice(sStart, m), pairs, unmatched);
  }
  return { pairs, unmatched };
}

function matchAction(
  action: 'open' | 'close',
  gateLegs: InternalLeg[],
  shortLegs: InternalLeg[],
): { pairs: PairedExecution[]; unmatched: LegExecution[] } {
  const buckets = new Map<string, { gates: InternalLeg[]; shorts: InternalLeg[] }>();
  const unmatched: LegExecution[] = [];
  for (const leg of gateLegs) {
    if (!leg.baseCoin || !leg.quoteCoin) {
      unmatched.push(toPublicLeg(leg, 'unpaired'));
      continue;
    }
    const key = `${leg.baseCoin}:${leg.quoteCoin}:${leg.qty}`;
    const bucket = buckets.get(key) ?? { gates: [], shorts: [] };
    bucket.gates.push(leg);
    buckets.set(key, bucket);
  }
  for (const leg of shortLegs) {
    if (!leg.baseCoin || !leg.quoteCoin) {
      unmatched.push(toPublicLeg(leg, 'unpaired'));
      continue;
    }
    const key = `${leg.baseCoin}:${leg.quoteCoin}:${leg.qty}`;
    const bucket = buckets.get(key) ?? { gates: [], shorts: [] };
    bucket.shorts.push(leg);
    buckets.set(key, bucket);
  }
  const pairs: PairedExecution[] = [];
  for (const { gates, shorts } of buckets.values()) {
    const res = matchSameQty(action, gates, shorts);
    pairs.push(...res.pairs);
    unmatched.push(...res.unmatched);
  }
  return { pairs, unmatched };
}

// Linked batch orders (POC/RPI + Market/IOC and Dual-FOK first + delayed/sliced hedges) share an opaque batch id.
// Balance orders never participate in time-based matching. Only a verified
// opposite-leg repair can complete its original batch.
const linkedPrefix = /^(?:koru|cx)-[mrifh]-/;
export const balancePrefix = /^(?:koru|cx)-b[rh]-|^cx-reb-/;
const jobReference = (text: string) => linkedPrefix.test(text) || balancePrefix.test(text) || fokReference.test(text);
function linkedPair(group: InternalLeg[], lookup: (leg: InternalLeg) => Order | undefined, live: Set<string>): PairedExecution | undefined {
  const makers = group.filter(l => l.orderId && makerBatch(l.text ?? '', lookup(l)?.tif) !== undefined);
  const makerLeg = makers.length === 1
    ? makers[0]
    : (makers.length === 0
      ? (group.find(l => /^(?:koru|cx)-f-/.test(l.text ?? '')) ?? group.find(l => l.venue === 'GATE'))
      : undefined);
  if (!makerLeg || makers.length > 1) return;
  const hedges = group.filter(l => l !== makerLeg);
  if (!hedges.length || group.some(l => l.incomplete || !l.orderId || live.has(referenceKey(l, l.orderId)))) return;
  const first = hedges[0];
  const isGenericBatch = (makerLeg.text ?? '').startsWith('cx-') || hedges.some(h => (h.text ?? '').startsWith('cx-'));
  if (!isGenericBatch && makerLeg.venue !== 'GATE' && first.venue !== 'GATE') return;
  const makerOrder = lookup(makerLeg);
  const firstOrder = lookup(first);
  const makerSym = makerOrder ? safeRecordSymbol(makerOrder) : makerLeg.resolvedSymbol;
  const makerBase = makerSym ? baseCoinOf(makerSym) : null;
  const makerQuote = makerSym ? quoteCoinOf(makerSym) : null;
  if (!makerBase || !makerQuote) return;
  const firstSym = firstOrder ? safeRecordSymbol(firstOrder) : first.resolvedSymbol;
  if (!firstSym || baseCoinOf(firstSym) !== makerBase || quoteCoinOf(firstSym) !== makerQuote) return;
  if (makerLeg.venue === first.venue && makerSym === firstSym) return;
  const closing = isGenericBatch && typeof makerLeg.reduceOnly === 'boolean'
    ? makerLeg.reduceOnly
    : (makerLeg.venue === 'GATE' ? makerLeg.side === 'SELL' : first.side === 'SELL');
  if (isMarketOrder(makerOrder)) return;
  const tif = makerOrder?.tif;
  const maker = makerBatch(makerLeg.text ?? '', tif);
  const fokId = makerLeg.text?.match(/^(?:koru|cx)-f-([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/)?.[1];
  const id = maker?.id ?? fokId;
  const mode = maker?.mode ?? 'fok';
  if (!id || (!maker && (tif ?? 'FOK') !== 'FOK') || makerLeg.reduceOnly !== closing ||
      new Set(hedges.map(h => h.text)).size !== hedges.length) return;
  let sawMarket = false;
  let sawLimitIoc = false;
  const fokHedgeRe = new RegExp(`^(?:koru|cx)-h-${id}-[0-9a-f]{16}$`);
  if (hedges.some(h => {
    if (h.venue !== first.venue || h.side === makerLeg.side || h.reduceOnly !== closing) return true;
    const hedgeOrder = lookup(h);
    const hedgeSym = hedgeOrder ? safeRecordSymbol(hedgeOrder) : h.resolvedSymbol;
    if (!hedgeSym || baseCoinOf(hedgeSym) !== makerBase || quoteCoinOf(hedgeSym) !== makerQuote) return true;
    if (isMarketOrder(hedgeOrder)) {
      sawMarket = true;
      const okVenue = isGenericBatch ? isMarketOrderVenue(h.venue) : h.venue === 'BINANCE';
      return !maker || !okVenue || hedgeOrder?.tif !== 'IOC' || iocBatch(h.text ?? '') !== id;
    }
    const hedgeTif = hedgeOrder?.tif ?? 'FOK';
    if (hedgeTif === 'IOC') {
      sawLimitIoc = true;
      return iocBatch(h.text ?? '') !== id;
    }
    return hedgeTif !== 'FOK' || !(fokHedgeRe.test(h.text ?? '') ||
      h.text?.startsWith(closing ? 'koru-br-' : 'koru-bh-'));
  })) return;
  const qty = hedges.reduce((n, h) => n.plus(h.qtyDec), new D(0));
  if (!qty.eq(makerLeg.qtyDec)) return;
  const value = hedges.reduce((n, h) => n.plus(h.notionalDec), new D(0));
  const hedgeCombined: InternalLeg = hedges.length === 1 ? first : {
    ...first, key: 'hedge:' + id, text: undefined, orderId: undefined,
    qty: qty.toFixed(), qtyDec: qty, notional: value.toFixed(), notionalDec: value,
    vwap: value.div(qty).toDecimalPlaces(12).toFixed(), fee: combineFeeSummaries(hedges.map(h => h.fee)),
    fillCount: hedges.reduce((n, h) => n + h.fillCount, 0),
    at: Math.max(...hedges.map(h => h.at)), earliestAt: Math.min(...hedges.map(h => h.earliestAt)),
    source: hedges.every(h => h.source === 'trades') ? 'trades' : 'order',
  };
  const makerIsLongLeg = isGenericBatch
    ? (closing ? makerLeg.side === 'SELL' : makerLeg.side === 'BUY')
    : makerLeg.venue === 'GATE';
  const gate = makerIsLongLeg ? makerLeg : hedgeCombined;
  const short = makerIsLongLeg ? hedgeCombined : makerLeg;
  const hedgeOrderType: OrderType | undefined = maker
    ? (sawMarket ? 'MARKET' : sawLimitIoc ? 'LIMIT' : undefined)
    : (sawLimitIoc ? 'LIMIT' : undefined);
  const pair = matchSameQty(closing ? 'close' : 'open', [gate], [short], mode, hedgeOrderType).pairs[0];
  if (pair && (maker || sawLimitIoc)) {
    const repairs = hedges.filter(h => /^(?:koru|cx)-(?:h|bh|br)-/.test(h.text ?? '') || (!maker && iocBatch(h.text ?? '') === id)).length;
    if (repairs) pair.fokRepair = repairs === hedges.length ? 'full' : 'partial';
  }
  return pair;
}

function referenceKey(row: Pick<Order, 'venue' | 'symbol'>, id: string): string {
  return row.venue + ':' + (safeRecordSymbol(row) ?? '') + ':' + id;
}

export function historyRowKey(row: Pick<Order, 'venue' | 'symbol' | 'id'>): string {
  return referenceKey(row, row.id);
}

function crossesLimit(order: Order, trade: Trade): boolean {
  if (isMarketOrder(order)) return false;
  const limit = safeDec(order.price), price = safeDec(trade.price);
  return !limit || !price || (order.side === 'BUY' ? price.gt(limit) : price.lt(limit));
}

export function analyzeCrossExHistory(
  orders: readonly Order[],
  trades: readonly Trade[],
  opts: AnalyzeOptions = {},
): HistoryAnalysis {
  const ordersTruncated = Boolean(opts.ordersTruncated);
  const tradesTruncated = Boolean(opts.tradesTruncated);

  // Each contract is paged independently. A missing page must never change
  // which order owns a fill or which contract receives its fees.
  const byContract = new Map<string, Order>();
  for (const order of orders) {
    const key = historyRowKey(order);
    if (byContract.has(key)) continue;
    byContract.set(key, order);
  }
  const uniqueOrders = [...byContract.values()];
  const lookup = (row: Pick<Trade, 'orderId' | 'venue' | 'symbol'>) =>
    row.orderId ? byContract.get(referenceKey(row, row.orderId)) : undefined;

  const uniqueTrades: Trade[] = [];
  const seenTradeIds = new Set<string>();
  for (const trade of trades) {
    const key = historyRowKey(trade);
    if (seenTradeIds.has(key)) continue;
    seenTradeIds.add(key);
    uniqueTrades.push(trade);
  }

  const repairOrders = new Map<string, Order>();
  if (opts.repairBatches) {
    for (const order of uniqueOrders) {
      if (Object.hasOwn(opts.repairBatches, order.text)) repairOrders.set(order.text, order);
    }
  }
  const openOrderIds = new Set<string>();
  const openOrdersBySideText = new Set<string>();
  const openFilledSides = new Set<string>();
  for (const openOrder of opts.openOrders ?? []) {
    openOrderIds.add(historyRowKey(openOrder));
    if (openOrder.text) {
      const linked = repairOrders.get(openOrder.text);
      if (linked) openOrderIds.add(historyRowKey(linked));
      openOrdersBySideText.add(referenceKey(openOrder, openOrder.side + ':' + openOrder.text));
    }
    const openFilled = safeDec(openOrder.filled);
    if (openFilled && openFilled.gt(0)) {
      openFilledSides.add(referenceKey(openOrder, openOrder.side));
    }
  }

  const textKey = (row: Order | Trade) => referenceKey(row, row.side + ':' + row.text);
  const venueTextKey = (row: Order | Trade) => row.venue + ':' + row.side + ':' + row.text;
  const ordersByContractText = new Map<string, Order[]>();
  // A lone reference on a different contract is conflicting evidence. Never
  // use a shared label (e.g. "web") to charge one contract's fills to another.
  const loneReferences = new Map<string, Order | null>();
  for (const order of uniqueOrders) {
    if (order.text) {
      const k = textKey(order);
      const list = ordersByContractText.get(k) ?? [];
      list.push(order);
      ordersByContractText.set(k, list);
      const ref = venueTextKey(order);
      loneReferences.set(ref, loneReferences.has(ref) ? null : order);
    }
  }
  for (const trade of uniqueTrades) {
    const order = lookup(trade);
    if (order?.text) loneReferences.delete(venueTextKey(order));
    if (trade.text && ordersByContractText.has(textKey(trade))) loneReferences.delete(venueTextKey(trade));
  }

  const orderFills = new Map<Order, Trade[]>();
  const orderInconsistent = new Set<Order>();
  const orphanOidGroups = new Map<string, Trade[]>();
  const orphanTxtGroups = new Map<string, Trade[]>();
  const ambiguousTextTrades: Array<{ trade: Trade; matches: Order[] }> = [];
  const anonymousTrades: Trade[] = [];

  for (const trade of uniqueTrades) {
    const order = lookup(trade);
    const linked = trade.text && repairOrders.get(trade.text);
    if (linked && ((trade.orderId && order !== linked) || trade.venue !== linked.venue ||
        trade.side !== linked.side || safeRecordSymbol(trade) !== safeRecordSymbol(linked))) {
      // Do not also collect this contradictory fill as a separate fee-bearing leg.
      orderInconsistent.add(linked);
      if (order) orderInconsistent.add(order);
      continue;
    }
    if (order) {
      const list = orderFills.get(order) ?? [];
      list.push(trade);
      orderFills.set(order, list);
      const filled = safeDec(order.filled);
      if (order.venue !== trade.venue || order.side !== trade.side || !filled || filled.lte(0) ||
          safeRecordSymbol(order) !== safeRecordSymbol(trade) ||
          (trade.text && trade.text !== order.text && (jobReference(trade.text) || jobReference(order.text)))) {
        orderInconsistent.add(order);
      }
      continue;
    }
    if (trade.orderId) {
      const key = 'oid:' + referenceKey(trade, trade.orderId);
      const list = orphanOidGroups.get(key) ?? [];
      list.push(trade);
      orphanOidGroups.set(key, list);
      continue;
    }
    if (trade.text) {
      const matches = ordersByContractText.get(textKey(trade));
      if (matches && matches.length === 1) {
        const match = matches[0];
        const list = orderFills.get(match) ?? [];
        list.push(trade);
        orderFills.set(match, list);
        const filled = safeDec(match.filled);
        if (!filled || filled.lte(0) || safeRecordSymbol(match) !== safeRecordSymbol(trade)) {
          orderInconsistent.add(match);
        }
        continue;
      }
      if (matches && matches.length > 1) {
        ambiguousTextTrades.push({ trade, matches });
        continue;
      }
      const conflict = loneReferences.get(venueTextKey(trade));
      if (conflict) orderInconsistent.add(conflict);
      const key = referenceKey(trade, trade.side + ':txt:' + trade.text);
      const list = orphanTxtGroups.get(key) ?? [];
      list.push(trade);
      orphanTxtGroups.set(key, list);
      continue;
    }
    anonymousTrades.push(trade);
  }

  const hasUnattributedFill = (order: Order): boolean => {
    const filled = safeDec(order.filled);
    if (!filled || filled.lte(0)) return false;
    const fills = orderFills.get(order);
    if (!fills || !fills.length) return true;
    const summed = sumFills(fills);
    return !summed || summed.qty.lt(filled);
  };

  for (const { trade, matches } of ambiguousTextTrades) {
    const anyFilled = matches.some(o => {
      const f = safeDec(o.filled);
      return Boolean(f && f.gt(0));
    });
    if (!anyFilled) {
      // Every matching order reports 0 filled yet a trade carries the same (venue, side, text).
      const target = matches[0];
      const list = orderFills.get(target) ?? [];
      list.push(trade);
      orderFills.set(target, list);
      orderInconsistent.add(target);
      continue;
    }
    if (matches.some(hasUnattributedFill)) {
      // Filled orders in this ambiguous text bucket already represent the execution via order fallback.
      continue;
    }
    const key = referenceKey(trade, trade.side + ':txt:' + trade.text);
    const list = orphanTxtGroups.get(key) ?? [];
    list.push(trade);
    orphanTxtGroups.set(key, list);
  }

  const unattributedSides = new Set<string>();
  for (const order of uniqueOrders) {
    if (repairOrders.has(order.text) && orderFills.get(order)?.some(fill => crossesLimit(order, fill))) {
      orderInconsistent.add(order);
    }
    if (hasUnattributedFill(order) || orderInconsistent.has(order)) {
      unattributedSides.add(referenceKey(order, order.side));
    }
  }

  const orphanGroups = new Map<string, Trade[]>();
  // A reused number alone never links contracts. Until an order is loaded
  // for its own group, also exclude such orphans from time/quantity guesses.
  const seenOrderIds = new Set(uniqueOrders.map(o => o.id));
  const unconfirmedIds = new Set<string>();
  for (const [key, fills] of orphanOidGroups) {
    const id = fills[0].orderId!;
    if (seenOrderIds.has(id)) unconfirmedIds.add(id);
    seenOrderIds.add(id);
    orphanGroups.set(key, fills);
  }
  for (const [baseKey, fills] of orphanTxtGroups) {
    const sorted = [...fills].sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
    let sub: Trade[] = [];
    let subIdx = 0;
    for (const fill of sorted) {
      if (sub.length > 0 && fill.at - sub[sub.length - 1].at > ORPHAN_TEXT_SPLIT_MS) {
        orphanGroups.set(subIdx === 0 ? baseKey : `${baseKey}#${subIdx}`, sub);
        sub = [];
        subIdx++;
      }
      sub.push(fill);
    }
    if (sub.length > 0) {
      orphanGroups.set(subIdx === 0 ? baseKey : `${baseKey}#${subIdx}`, sub);
    }
  }
  for (const trade of anonymousTrades) {
    if (unattributedSides.has(referenceKey(trade, trade.side))) {
      // A filled order on this contract and side already represents the anonymous fill.
      continue;
    }
    orphanGroups.set('tid:' + historyRowKey(trade), [trade]);
  }

  const minKoruTradeAt = uniqueTrades.length
    ? uniqueTrades.reduce((min, trade) => Math.min(min, trade.at), Infinity)
    : null;

  const legs: InternalLeg[] = [];
  const orderFees = new Map<string, FeeSummary>();

  for (const order of uniqueOrders) {
    const sym = safeRecordSymbol(order);
    const symMeta = {
      ...(order.symbol ? { symbol: order.symbol } : {}),
      resolvedSymbol: sym,
      baseCoin: sym ? baseCoinOf(sym) : null,
      quoteCoin: sym ? quoteCoinOf(sym) : null,
    };
    const filled = safeDec(order.filled);
    const fills = orderFills.get(order) ?? [];
    const key = historyRowKey(order);
    if (!filled || filled.lte(0)) {
      if (fills.length > 0) {
        const summed = sumFills(fills);
        const rawFee = { ...summarizeEntries(fills), complete: false };
        orderFees.set(key, rawFee);
        if (summed) {
          legs.push({
            key: `ord:${key}`,
            venue: fills[0].venue,
            ...symMeta,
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

    if (orderInconsistent.has(order)) {
      const summed = fills.length ? sumFills(fills) : null;
      const econ = average && average.gt(0) ? trustedOrderEconomics(order, filled, average) : null;
      const notional = econ ? econ.notional : summed?.notional ?? new D(0);
      const vwap = econ ? econ.vwap : summed ? summed.notional.div(summed.qty) : new D(0);
      const inconsistentFee = { ...orderFee, complete: false };
      orderFees.set(key, inconsistentFee);
      legs.push({
        key: `ord:${key}`,
        venue: order.venue,
        ...symMeta,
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
        fee: inconsistentFee,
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
        const econ = average && average.gt(0) ? trustedOrderEconomics(order, filled, average) : null;
        const notional = econ ? econ.notional : summed?.notional ?? new D(0);
        const vwap = econ ? econ.vwap : summed ? summed.notional.div(summed.qty) : new D(0);
        const inconsistentFee = { ...orderFee, complete: false };
        orderFees.set(key, inconsistentFee);
        legs.push({
          key: `ord:${key}`,
          venue: order.venue,
          ...symMeta,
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
          fee: inconsistentFee,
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
        const legFee = order.terminal ? chosen.fee : { ...chosen.fee, complete: false };
        orderFees.set(key, legFee);
        legs.push({
          key: `ord:${key}`,
          venue: order.venue,
          ...symMeta,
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
          fee: legFee,
          source: chosen.source,
          incomplete: !order.terminal,
          ...(order.terminal ? {} : { reason: 'non-terminal' as const }),
          qtyDec: filled,
          notionalDec: summed.notional,
        });
        continue;
      }

      // Trade window truncated for this order (summed.qty < filled): fall back to order totals only.
      if (order.terminal && average && average.gt(0)) {
        orderFees.set(key, orderFee);
        const econ = trustedOrderEconomics(order, filled, average);
        legs.push({
          key: `ord:${key}`,
          venue: order.venue,
          ...symMeta,
          side: order.side,
          reduceOnly: order.reduceOnly,
          orderId: order.id,
          text: order.text || undefined,
          qty: normalizeZero(filled),
          notional: normalizeZero(econ.notional),
          vwap: normalizeZero(econ.vwap.toDecimalPlaces(12)),
          at: order.at,
          earliestAt: order.at,
          fillCount: fills.length,
          fee: orderFee,
          source: 'order',
          incomplete: false,
          qtyDec: filled,
          notionalDec: econ.notional,
        });
      } else {
        const econ = average && average.gt(0) ? trustedOrderEconomics(order, filled, average) : null;
        const notional = econ ? econ.notional : summed.notional;
        const vwap = econ ? econ.vwap : summed.notional.div(summed.qty);
        const incompleteFee = { ...orderFee, complete: false };
        orderFees.set(key, incompleteFee);
        legs.push({
          key: `ord:${key}`,
          venue: order.venue,
          ...symMeta,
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
          fee: incompleteFee,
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
    if (order.terminal && average && average.gt(0)) {
      orderFees.set(key, orderFee);
      const econ = trustedOrderEconomics(order, filled, average);
      legs.push({
        key: `ord:${key}`,
        venue: order.venue,
        ...symMeta,
        side: order.side,
        reduceOnly: order.reduceOnly,
        orderId: order.id,
        text: order.text || undefined,
        qty: normalizeZero(filled),
        notional: normalizeZero(econ.notional),
        vwap: normalizeZero(econ.vwap.toDecimalPlaces(12)),
        at: order.at,
        earliestAt: order.at,
        fillCount: 0,
        fee: orderFee,
        source: 'order',
        incomplete: false,
        qtyDec: filled,
        notionalDec: econ.notional,
      });
    } else {
      const econ = average && average.gt(0) ? trustedOrderEconomics(order, filled, average) : null;
      const notional = econ ? econ.notional : new D(0);
      const vwap = econ ? econ.vwap : new D(0);
      const incompleteFee = { ...orderFee, complete: false };
      orderFees.set(key, incompleteFee);
      legs.push({
        key: `ord:${key}`,
        venue: order.venue,
        ...symMeta,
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
        fee: incompleteFee,
        source: 'order',
        incomplete: true,
        reason: 'non-terminal',
        qtyDec: filled,
        notionalDec: notional,
      });
    }
  }

  const hasMaker = opts.makerJob || [...uniqueOrders, ...opts.openOrders ?? []].some(o =>
    incremental(o.tif) || isMarketOrder(o) || linkedPrefix.test(o.text) || balancePrefix.test(o.text)) ||
    uniqueTrades.some(t => linkedPrefix.test(t.text ?? '') || balancePrefix.test(t.text ?? ''));
  for (const [key, fills] of orphanGroups) {
    const first = fills[0];
    const firstSym = safeRecordSymbol(first);
    const conflictingText = !first.orderId && !!first.text && !!loneReferences.get(venueTextKey(first));
    const hasReference = fills.some(f => jobReference(f.text ?? ''));
    const uniform = !conflictingText && fills.every(f => f.venue === first.venue && f.side === first.side &&
      safeRecordSymbol(f) === firstSym && (!hasReference || f.text === first.text));
    const summed = sumFills(fills);
    if (!summed) continue;
    const rawFee = summarizeEntries(fills);
    const fromOpenOrder = fills.some(f =>
      (f.orderId != null && openOrderIds.has(referenceKey(f, f.orderId)))
      || (!f.orderId && Boolean(f.text) && openOrdersBySideText.has(referenceKey(f, f.side + ':' + f.text)))
      || (!f.orderId && !f.text && openFilledSides.has(referenceKey(f, f.side))),
    );
    const symbolTruncatedTail = firstSym !== undefined ? opts.truncatedTailBySymbol?.[firstSym] : undefined;
    const venueTruncatedTail = opts.truncatedTailByVenue?.[first.venue];
    const hasScopedTruncatedTail = Boolean(opts.truncatedTailBySymbol || opts.truncatedTailByVenue);
    const effectiveTruncatedTail = opts.truncatedTailBySymbol && firstSym !== undefined
      ? symbolTruncatedTail
      : venueTruncatedTail;
    const truncatedBoundary = Boolean(
      !fromOpenOrder && (
        hasScopedTruncatedTail
          ? effectiveTruncatedTail !== undefined && summed.earliestAt <= effectiveTruncatedTail + TRUNCATED_TAIL_GUARD_MS
          : tradesTruncated && minKoruTradeAt !== null && summed.earliestAt <= minKoruTradeAt + TRUNCATED_TAIL_GUARD_MS
      ),
    );
    const ambiguous = (first.orderId && unconfirmedIds.has(first.orderId)) ||
      fills.some(f => !f.text && (ordersTruncated || hasMaker || f.role === 'MAKER'));
    const incomplete = !uniform || fromOpenOrder || truncatedBoundary || ambiguous;
    const reason: UnmatchedReason | undefined = !uniform
      ? 'inconsistent'
      : fromOpenOrder
        ? 'non-terminal'
        : truncatedBoundary
          ? 'truncated-boundary'
          : ambiguous ? 'unpaired' : undefined;
    legs.push({
      key: `trd:${key}`,
      venue: first.venue,
      ...(first.symbol ? { symbol: first.symbol } : {}),
      resolvedSymbol: firstSym,
      baseCoin: firstSym ? baseCoinOf(firstSym) : null,
      quoteCoin: firstSym ? quoteCoinOf(firstSym) : null,
      side: first.side,
      orderId: first.orderId,
      text: first.text,
      qty: normalizeZero(summed.qty),
      notional: normalizeZero(summed.notional),
      vwap: normalizeZero(summed.notional.div(summed.qty).toDecimalPlaces(12)),
      at: summed.at,
      earliestAt: summed.earliestAt,
      fillCount: fills.length,
      fee: !uniform || fromOpenOrder ? { ...rawFee, complete: false } : rawFee,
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
  const groups = new Map<string, InternalLeg[]>();

  for (const leg of legs) {
    const order = lookup(leg);
    const tif = order?.tif;
    const repairBatch = leg.text && /^koru-b[rh]-/.test(leg.text) && order?.text === leg.text
      ? opts.repairBatches?.[leg.text] : undefined;
    if (balancePrefix.test(leg.text ?? '') && !repairBatch) {
      unmatched.push(toPublicLeg(leg, leg.reason ?? 'balance'));
      continue;
    }
    if (repairBatch || linkedPrefix.test(leg.text ?? '') || incremental(tif) || isMarketOrder(order)) {
      const key = repairBatch ?? makerBatch(leg.text ?? '', tif)?.id
        ?? iocBatch(leg.text ?? '')
        ?? leg.text?.match(/^(?:koru|cx)-[fh]-([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})(?:-[0-9a-f]{16})?$/)?.[1]
        ?? '';
      const group = groups.get(key) ?? [];
      group.push(leg);
      groups.set(key, group);
      continue;
    }
    // Linking a trade by exchange order ID cannot restore a missing batch ID.
    // A previous maker job can also be outside the current history window.
    const ambiguous = !leg.text && !tif && (hasMaker || ordersTruncated ||
      (order && orderFills.get(order)?.some(fill => fill.role === 'MAKER')));
    if (leg.incomplete || ambiguous) {
      unmatched.push(toPublicLeg(leg, leg.reason ?? 'unpaired'));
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

  const pairs = [...openResult.pairs, ...closeResult.pairs];
  for (const group of groups.values()) {
    const pair = linkedPair(group, lookup, openOrderIds);
    if (pair) pairs.push(pair);
    else unmatched.push(...group.map(leg => toPublicLeg(leg, leg.reason ?? 'unpaired')));
  }
  pairs.sort((a, b) => b.at - a.at || a.id.localeCompare(b.id));
  const allUnmatched = [...unmatched, ...openResult.unmatched, ...closeResult.unmatched].sort(
    (a, b) => b.at - a.at || a.key.localeCompare(b.key),
  );

  const pairedBase = pairs[0]?.baseCoin ?? 'KORU';
  const singleBase = pairs.every(pair => (pair.baseCoin ?? 'KORU') === pairedBase);
  let pairedQty = new D(0);
  let totalBuy = new D(0);
  let totalSell = new D(0);
  let totalSpreadLossDec = new D(0);

  for (const pair of pairs) {
    if (singleBase) pairedQty = pairedQty.plus(pair.qty);
    totalBuy = totalBuy.plus(pair.buyNotional);
    totalSell = totalSell.plus(pair.sellNotional);
    totalSpreadLossDec = totalSpreadLossDec.plus(pair.spreadLoss);
  }

  const pairedFees = combineFeeSummaries(pairs.map(p => p.fee));
  const unmatchedFees = combineFeeSummaries(allUnmatched.map(u => u.fee));
  const allFees = combineFeeSummaries([...pairs.map(p => p.fee), ...allUnmatched.map(u => u.fee)]);
  const quoteSet = new Set(pairs.map(p => p.quoteCoin ?? 'USDT'));
  const hasNonUsdtQuote = pairs.some(p => (p.quoteCoin ?? 'USDT') !== 'USDT');
  const singleQuote = quoteSet.size === 1;
  const feeReason = pairs.length ? feeUnavailableReason(pairedFees) : null;
  const costReason: CostUnavailableReason | null = pairs.length
    ? (hasNonUsdtQuote ? (feeReason ?? 'non-usdt-quote') : feeReason)
    : null;
  const totalCostUsdt = pairs.length && !hasNonUsdtQuote && costReason === null
    ? normalizeZero(totalSpreadLossDec.plus(pairedFees.byCoin.USDT ?? '0'))
    : null;
  const weightedSpreadBps = pairs.length && singleQuote && totalBuy.gt(0)
    ? normalizeZero(totalSell.minus(totalBuy).div(totalBuy).mul(10_000).toDecimalPlaces(8))
    : null;

  return {
    pairs,
    unmatched: allUnmatched,
    orderFees,
    summary: {
      pairedCount: pairs.length,
      pairedQty: singleBase ? normalizeZero(pairedQty) : null,
      ...(singleBase && pairedBase !== 'KORU' ? { pairedBase } : {}),
      totalSpreadLoss: pairs.length && !hasNonUsdtQuote ? normalizeZero(totalSpreadLossDec) : null,
      totalSpreadPnl: pairs.length && !hasNonUsdtQuote ? normalizeZero(totalSpreadLossDec.negated()) : null,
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

export type CrossExLocalHistoryViewMode = 'failures' | 'orders' | 'pairs' | 'all';
export const CROSSEX_LOCAL_HISTORY_VIEWS: readonly CrossExLocalHistoryViewMode[] = ['failures', 'orders', 'pairs', 'all'];
export const CROSSEX_LOCAL_HISTORY_STATUSES = ['FILLED', 'CANCELLED', 'REJECT', 'FAIL', 'PARTIALLY_FILLED'] as const;
export type CrossExLocalHistoryStatus = typeof CROSSEX_LOCAL_HISTORY_STATUSES[number];

export interface CrossExLocalHistoryQuery {
  pair?: string;
  view: CrossExLocalHistoryViewMode;
  status?: CrossExLocalHistoryStatus;
  limit: number;
  page: number;
}

export interface CrossExLocalHistorySnapshot {
  readonly now: number;
  readonly source: 'local_ledger';
  readonly complete: false;
  readonly note: string;
  readonly pairKey: string | null;
  readonly view: CrossExLocalHistoryViewMode;
  readonly status: CrossExLocalHistoryStatus | null;
  readonly truncated: boolean;
  readonly page: number;
  readonly limit: number;
  readonly total: number;
  readonly ordersTotal?: number;
  readonly pairsTotal?: number;
  readonly summary: {
    readonly totalOrders: number;
    readonly pairedCount: number;
    readonly unmatchedCount: number;
    readonly byStatus: Record<string, number>;
    readonly byRejectionCode: Record<string, number>;
  };
  readonly orders?: readonly Order[];
  readonly pairs?: readonly PairedExecution[];
}

export function buildCrossExLocalHistory(
  sources: readonly { rows: readonly { order: Order }[]; lastOrders?: readonly Order[]; truncated: boolean }[],
  query: CrossExLocalHistoryQuery,
  now: number,
  pairKeyFilter: string | null,
): CrossExLocalHistorySnapshot {
  const byKey = new Map<string, Order>();
  let truncated = false;
  for (const src of sources) {
    if (src.truncated) truncated = true;
    for (const rec of src.rows) {
      byKey.set(historyRowKey(rec.order), rec.order);
    }
    for (const o of src.lastOrders ?? []) {
      const k = historyRowKey(o);
      const prev = byKey.get(k);
      if (!prev || o.at > prev.at || (o.rejectionReason && !prev.rejectionReason)) {
        byKey.set(k, o);
      }
    }
  }
  const allOrders = [...byKey.values()].sort((a, b) => b.at - a.at || (a.text < b.text ? 1 : -1));
  const analysis = analyzeCrossExHistory(allOrders, [], { ordersTruncated: truncated, tradesTruncated: true });
  const byStatus: Record<string, number> = {};
  const byRejectionCode: Record<string, number> = {};
  for (const o of allOrders) {
    byStatus[o.status] = (byStatus[o.status] ?? 0) + 1;
    if (o.rejectionCode) byRejectionCode[o.rejectionCode] = (byRejectionCode[o.rejectionCode] ?? 0) + 1;
  }
  const isFailure = (o: Order) => {
    if (o.status === 'CANCELLED' || o.status === 'REJECT' || o.status === 'FAIL') return true;
    if (o.rejection || o.rejectionCode || o.rejectionReason) return true;
    try { return o.terminal && new D(o.filled).lt(o.qty); } catch { return false; }
  };
  const filteredOrders = allOrders.filter(o => {
    if (query.status && o.status !== query.status) return false;
    if (query.view === 'failures') return isFailure(o);
    return true;
  });
  const limit = Math.max(1, Math.min(100, Math.floor(query.limit)));
  const page = Math.max(1, Math.min(1000, Math.floor(query.page)));
  const offset = (page - 1) * limit;
  const sortedPairs = [...analysis.pairs].sort((a, b) => b.at - a.at);
  const total = query.view === 'pairs' ? sortedPairs.length : filteredOrders.length;
  return {
    now,
    source: 'local_ledger',
    complete: false,
    note: '仅基于本机执行账本（executions + job.lastOrders），零外网请求；不含交易所手工委托或逐笔成交流水。',
    pairKey: pairKeyFilter,
    view: query.view,
    status: query.status ?? null,
    truncated,
    page,
    limit,
    total,
    ...(query.view === 'all' ? { ordersTotal: filteredOrders.length, pairsTotal: sortedPairs.length } : {}),
    summary: {
      totalOrders: allOrders.length,
      pairedCount: analysis.summary.pairedCount,
      unmatchedCount: analysis.summary.unmatchedCount,
      byStatus,
      byRejectionCode,
    },
    ...(query.view === 'orders' || query.view === 'failures' || query.view === 'all'
      ? { orders: filteredOrders.slice(offset, offset + limit) }
      : {}),
    ...(query.view === 'pairs' || query.view === 'all'
      ? { pairs: sortedPairs.slice(offset, offset + limit) }
      : {}),
  };
}
