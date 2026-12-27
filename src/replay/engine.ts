// Deterministic event-driven historical replay engine:
// - Simulated clock strictly driven by recorded timestamps (zero wall-clock nondeterminism)
// - Configurable execution latency, Maker/Taker fees, L2 depth VWAP & L1 spread slippage
// - L100/L208/L227 guards: stale quote, two-leg window skew, crossed book, common step rounding,
//   minimum qty/notional, depth sufficiency, and multi-batch remainder reservation
// - Event-loop safety guardrails: max events, wall-clock timeout, heap delta ceiling,
//   and periodic setImmediate yields so live trading loops are never starved
import { randomUUID } from 'node:crypto';
import { cmp, fromUnits, units } from '../decimal.ts';
import { computeReplayInputHash, isValidBookTop, isValidDepthBook, legMapKey } from './format.ts';
import {
  type ReplayDepthLevel,
  type ReplayEquityPoint,
  type ReplayEvent,
  type ReplayExecutionParams,
  type ReplayInstrumentSpec,
  type ReplayParsedDataset,
  type ReplayRejectionReason,
  type ReplayReport,
  type ReplayStrategyId,
  type ReplayStrategyParams,
  type ReplayTrade,
} from './types.ts';

export const DEFAULT_MAX_RUN_EVENTS = 100_000;
export const DEFAULT_MAX_RUN_ELAPSED_MS = 10_000;
export const DEFAULT_MAX_HEAP_DELTA_BYTES = 128 * 1024 * 1024;
export const YIELD_SLICE_EVENTS = 500;
const MAX_EQUITY_POINTS = 300;
export const MAX_REPORT_TRADES = 2_000;
const SCALE = 10n ** 18n;
const MS_PER_YEAR = 365 * 86_400_000;
const ZERO_STD_EPS = 1e-12;

export function contractMultiplierOf(spec: ReplayInstrumentSpec): number {
  const n = Number(spec.contractMultiplier ?? '1');
  return Number.isFinite(n) && n > 0 ? n : 1;
}

export interface LegMarketSnapshot {
  venue: string;
  symbol: string;
  spec: ReplayInstrumentSpec;
  quote: {
    bid: string;
    ask: string;
    bidQty?: string;
    askQty?: string;
    sourceTs: number;
    recvTs: number;
    seq: number;
  } | null;
  depth: {
    bids: readonly ReplayDepthLevel[];
    asks: readonly ReplayDepthLevel[];
    sourceTs: number;
    recvTs: number;
    seq: number;
  } | null;
  mark: { markPrice: string; indexPrice?: string; sourceTs: number; recvTs: number } | null;
  funding: { rate: string; intervalHours: number; nextFundingTs?: number; sourceTs: number; recvTs: number } | null;
}

export interface OpenSimPosition {
  id: number;
  direction: 'long-spread' | 'short-spread';
  openTs: number;
  legA: {
    venue: string;
    symbol: string;
    side: 'buy' | 'sell';
    qty: string;
    openPrice: string;
    triggerPrice: string;
  };
  legB: {
    venue: string;
    symbol: string;
    side: 'buy' | 'sell';
    qty: string;
    openPrice: string;
    triggerPrice: string;
  };
  notionalUsd: number;
  openFeeUsd: number;
  openSlippageUsd: number;
  entrySpread: number;
}

export interface StrategyOpenIntent {
  kind: 'open';
  direction: 'long-spread' | 'short-spread';
  legA: { venue: string; symbol: string; side: 'buy' | 'sell'; delayMs: number; maker: boolean };
  legB: { venue: string; symbol: string; side: 'buy' | 'sell'; delayMs: number; maker: boolean };
  orderNotionalUsd: number;
  equalQty: boolean;
  batches: number;
  entrySpread: number;
}

export interface StrategyCloseIntent {
  kind: 'close';
  positionId: number;
  legADelayMs: number;
  legBDelayMs: number;
  legAMaker: boolean;
  legBMaker: boolean;
  exitSpread: number;
  exitReason: 'regression' | 'stop-loss';
}

export type StrategyIntent = StrategyOpenIntent | StrategyCloseIntent;

export interface StrategyContext {
  nowTs: number;
  execution: ReplayExecutionParams;
  positions: readonly OpenSimPosition[];
  /** Position IDs that already have a pending close order in flight. */
  pendingCloseIds: ReadonlySet<number>;
  lastTradeCloseTs: number | null;
  getLeg(venue: string, symbol: string): LegMarketSnapshot | null;
  recordRejection(reason: ReplayRejectionReason): void;
}

export interface ReplayStrategyInstance {
  readonly id: ReplayStrategyId;
  onEvent(event: ReplayEvent, ctx: StrategyContext): StrategyIntent | readonly StrategyIntent[] | null;
  computeExitSpread?(closeA: number, closeB: number, pos: OpenSimPosition): number;
}

export interface ReplayEngineLimits {
  maxEvents?: number;
  maxElapsedMs?: number;
  maxHeapDeltaBytes?: number;
  yieldEvery?: number;
}

export interface RunReplayOptions {
  dataset: ReplayParsedDataset;
  strategy: ReplayStrategyInstance;
  execution: ReplayExecutionParams;
  strategyParams: ReplayStrategyParams;
  limits?: ReplayEngineLimits;
  signal?: AbortSignal;
  /** Deterministic override for run ID & createdAt in tests if desired. */
  runId?: string;
  createdAt?: number;
}

interface PendingLegFill {
  venue: string;
  symbol: string;
  side: 'buy' | 'sell';
  qtyUnits: bigint;
  dueAt: number;
  maker: boolean;
  triggerPrice: number;
  filledPrice: number | null;
  feeUsd: number;
  slippageUsd: number;
}

interface PendingOrderPair {
  kind: 'open' | 'close';
  direction: 'long-spread' | 'short-spread';
  positionId?: number;
  spreadValue: number;
  exitReason?: 'regression' | 'stop-loss';
  legA: PendingLegFill;
  legB: PendingLegFill;
  failed: boolean;
}

function gcdBigInt(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x;
}

function lcmBigInt(a: bigint, b: bigint): bigint | null {
  if (a <= 0n || b <= 0n) return null;
  const g = gcdBigInt(a, b);
  const res = (a / g) * b;
  // Cap absurdly large LCMs (e.g. incompatible decimals) at 1e27 scaled units.
  return res > SCALE * 1_000_000_000n ? null : res;
}

function quoteAgeMs(nowTs: number, sourceTs: number, recvTs: number): number {
  // L100: evaluate freshness against the earlier of sourceTs and recvTs.
  return nowTs - Math.min(sourceTs, recvTs);
}

function roundMoney(v: number): number {
  return Math.round(v * 10_000) / 10_000;
}

function roundMetric(v: number, digits = 4): number {
  const m = 10 ** digits;
  return Math.round(v * m) / m;
}

function formatPriceDecimal(price: number): string {
  return Math.abs(price) > 0 && Math.abs(price) < 0.01 ? price.toFixed(8) : price.toFixed(6);
}

function computeDefaultExitSpread(
  strategyId: ReplayStrategyId,
  strategyParams: ReplayStrategyParams,
  closeA: number,
  closeB: number,
): number {
  if (strategyId === 'native-spread') {
    return closeA > 0 ? ((closeB - closeA) / closeA) * 10_000 : 0;
  }
  if ('spreadMode' in strategyParams && strategyParams.spreadMode === 'bps') {
    return closeB > 0 ? ((closeA - closeB) / closeB) * 10_000 : 0;
  }
  return closeA - closeB;
}

const QUOTE_BOOK_VALID_CACHE = new WeakMap<object, boolean>();
const DEPTH_BOOK_VALID_CACHE = new WeakMap<object, boolean>();

function isQuoteTopValid(quote: NonNullable<LegMarketSnapshot['quote']>): boolean {
  let cached = QUOTE_BOOK_VALID_CACHE.get(quote);
  if (cached === undefined) {
    cached = isValidBookTop(quote.bid, quote.ask);
    QUOTE_BOOK_VALID_CACHE.set(quote, cached);
  }
  return cached;
}

function isDepthBookValid(depth: NonNullable<LegMarketSnapshot['depth']>): boolean {
  let cached = DEPTH_BOOK_VALID_CACHE.get(depth);
  if (cached === undefined) {
    cached = isValidDepthBook(depth.bids, depth.asks);
    DEPTH_BOOK_VALID_CACHE.set(depth, cached);
  }
  return cached;
}

function legHasFreshDepth(
  leg: LegMarketSnapshot,
  nowTs: number,
  execution: ReplayExecutionParams,
): leg is LegMarketSnapshot & { quote: NonNullable<LegMarketSnapshot['quote']>; depth: NonNullable<LegMarketSnapshot['depth']> } {
  return leg.quote !== null
    && leg.depth !== null
    && leg.depth.recvTs >= leg.quote.recvTs
    && leg.depth.sourceTs >= leg.quote.sourceTs
    && quoteAgeMs(nowTs, leg.depth.sourceTs, leg.depth.recvTs) <= execution.maxQuoteAgeMs;
}

/** Validates two-leg freshness, crossed books, and cross-window skew (L100). */
export function checkTwoLegWindow(
  legA: LegMarketSnapshot | null,
  legB: LegMarketSnapshot | null,
  nowTs: number,
  execution: ReplayExecutionParams,
): ReplayRejectionReason | null {
  if (!legA?.quote || !legB?.quote) return 'missing_quote';
  if (!isQuoteTopValid(legA.quote) || !isQuoteTopValid(legB.quote)) {
    return 'crossed_book';
  }
  if ((legHasFreshDepth(legA, nowTs, execution) && !isDepthBookValid(legA.depth))
    || (legHasFreshDepth(legB, nowTs, execution) && !isDepthBookValid(legB.depth))) {
    return 'crossed_book';
  }
  if (quoteAgeMs(nowTs, legA.quote.sourceTs, legA.quote.recvTs) > execution.maxQuoteAgeMs
    || quoteAgeMs(nowTs, legB.quote.sourceTs, legB.quote.recvTs) > execution.maxQuoteAgeMs) {
    return 'stale_quote';
  }
  const recvSkew = Math.abs(legA.quote.recvTs - legB.quote.recvTs);
  const srcSkew = Math.abs(legA.quote.sourceTs - legB.quote.sourceTs);
  if (Math.max(recvSkew, srcSkew) > execution.maxWindowSkewMs) {
    return 'window_skew';
  }
  return null;
}

/** Computes exact decimal quantities aligned to exchange step sizes, contract multipliers, and L227 batch remainder rules. */
function computeAlignedQuantities(
  legA: LegMarketSnapshot,
  legB: LegMarketSnapshot,
  orderNotionalUsd: number,
  equalQty: boolean,
  batches: number,
  priceA: number,
  priceB: number,
): { ok: true; qtyA: bigint; qtyB: bigint } | { ok: false; reason: ReplayRejectionReason } {
  const stepA = units(legA.spec.qtyStep);
  const stepB = units(legB.spec.qtyStep);
  const minQtyA = units(legA.spec.minQty);
  const minQtyB = units(legB.spec.minQty);
  const minNotionalA = Number(legA.spec.minNotional);
  const minNotionalB = Number(legB.spec.minNotional);
  const multUnitsA = units(legA.spec.contractMultiplier ?? '1');
  const multUnitsB = units(legB.spec.contractMultiplier ?? '1');
  const multA = contractMultiplierOf(legA.spec);
  const multB = contractMultiplierOf(legB.spec);

  if (stepA <= 0n || stepB <= 0n || multUnitsA <= 0n || multUnitsB <= 0n || priceA <= 0 || priceB <= 0 || orderNotionalUsd <= 0) {
    return { ok: false, reason: 'step_size' };
  }

  let qtyA: bigint;
  let qtyB: bigint;

  if (equalQty) {
    if (multUnitsA === multUnitsB) {
      const commonStep = lcmBigInt(stepA, stepB);
      if (!commonStep) return { ok: false, reason: 'step_size' };
      const refUnitNotional = Math.max(priceA * multA, priceB * multB);
      const rawQty = units((orderNotionalUsd / refUnitNotional).toFixed(12));
      const aligned = rawQty - (rawQty % commonStep);
      if (aligned <= 0n) return { ok: false, reason: 'step_size' };
      if (aligned < minQtyA || aligned < minQtyB) return { ok: false, reason: 'min_qty' };

      // L227: multi-batch orders must leave >= minQty for every batch including the final remainder.
      if (batches > 1) {
        const b = BigInt(batches);
        const minCommon = minQtyA > minQtyB ? minQtyA : minQtyB;
        const perBatchRaw = aligned / b;
        const perBatch = perBatchRaw - (perBatchRaw % commonStep);
        const remainder = aligned - perBatch * (b - 1n);
        if (perBatch < minCommon || remainder < minCommon) {
          return { ok: false, reason: 'batch_remainder' };
        }
        const batchNotionalA = Number(fromUnits(perBatch)) * priceA * multA;
        const batchNotionalB = Number(fromUnits(perBatch)) * priceB * multB;
        if (batchNotionalA < minNotionalA || batchNotionalB < minNotionalB) {
          return { ok: false, reason: 'batch_remainder' };
        }
      }
      qtyA = aligned;
      qtyB = aligned;
    } else {
      // Align equal underlying exposure (`qtyA * multA === qtyB * multB`) when contract multipliers differ.
      const prodA = stepA * multUnitsA;
      const prodB = stepB * multUnitsB;
      if (prodA % SCALE !== 0n || prodB % SCALE !== 0n) return { ok: false, reason: 'step_size' };
      const uStepA = prodA / SCALE;
      const uStepB = prodB / SCALE;
      const commonUnderlying = lcmBigInt(uStepA, uStepB);
      if (!commonUnderlying) return { ok: false, reason: 'step_size' };
      const refPrice = Math.max(priceA, priceB);
      const rawUnderlying = units((orderNotionalUsd / refPrice).toFixed(12));
      const alignedUnderlying = rawUnderlying - (rawUnderlying % commonUnderlying);
      if (alignedUnderlying <= 0n) return { ok: false, reason: 'step_size' };
      qtyA = (alignedUnderlying * SCALE) / multUnitsA;
      qtyB = (alignedUnderlying * SCALE) / multUnitsB;
      if (qtyA <= 0n || qtyB <= 0n) return { ok: false, reason: 'step_size' };
      if (qtyA < minQtyA || qtyB < minQtyB) return { ok: false, reason: 'min_qty' };

      if (batches > 1) {
        const b = BigInt(batches);
        const perBatchURaw = alignedUnderlying / b;
        const perBatchU = perBatchURaw - (perBatchURaw % commonUnderlying);
        const remU = alignedUnderlying - perBatchU * (b - 1n);
        const perBatchA = (perBatchU * SCALE) / multUnitsA;
        const remA = (remU * SCALE) / multUnitsA;
        const perBatchB = (perBatchU * SCALE) / multUnitsB;
        const remB = (remU * SCALE) / multUnitsB;
        if (perBatchA < minQtyA || remA < minQtyA || perBatchB < minQtyB || remB < minQtyB) {
          return { ok: false, reason: 'batch_remainder' };
        }
        const batchNotionalA = Number(fromUnits(perBatchA)) * priceA * multA;
        const batchNotionalB = Number(fromUnits(perBatchB)) * priceB * multB;
        if (batchNotionalA < minNotionalA || batchNotionalB < minNotionalB) {
          return { ok: false, reason: 'batch_remainder' };
        }
      }
    }
  } else {
    const rawA = units((orderNotionalUsd / (priceA * multA)).toFixed(12));
    const rawB = units((orderNotionalUsd / (priceB * multB)).toFixed(12));
    qtyA = rawA - (rawA % stepA);
    qtyB = rawB - (rawB % stepB);
    if (qtyA <= 0n || qtyB <= 0n) return { ok: false, reason: 'step_size' };
    if (qtyA < minQtyA || qtyB < minQtyB) return { ok: false, reason: 'min_qty' };
  }

  const notionalA = Number(fromUnits(qtyA)) * priceA * multA;
  const notionalB = Number(fromUnits(qtyB)) * priceB * multB;
  if (notionalA < minNotionalA || notionalB < minNotionalB) {
    return { ok: false, reason: 'min_notional' };
  }
  return { ok: true, qtyA, qtyB };
}

/** Simulates filling a single leg against fresh L2 depth (preferred) or L1 book + slippageBps. */
function simulateLegFill(
  leg: LegMarketSnapshot | null,
  side: 'buy' | 'sell',
  qtyUnits: bigint,
  nowTs: number,
  execution: ReplayExecutionParams,
  maker: boolean,
  triggerPrice: number,
): { ok: true; fillPrice: number; feeUsd: number; slippageUsd: number } | { ok: false; reason: ReplayRejectionReason } {
  if (!leg?.quote) return { ok: false, reason: 'missing_quote' };
  if (!isValidBookTop(leg.quote.bid, leg.quote.ask)) return { ok: false, reason: 'crossed_book' };
  if (quoteAgeMs(nowTs, leg.quote.sourceTs, leg.quote.recvTs) > execution.maxQuoteAgeMs) {
    return { ok: false, reason: 'stale_quote' };
  }

  let basePrice: number;
  // L100: never let an older L2 depth snapshot override a newer L1 quote.
  if (legHasFreshDepth(leg, nowTs, execution)) {
    if (!isDepthBookValid(leg.depth)) {
      return { ok: false, reason: 'crossed_book' };
    }
    const levels = side === 'buy' ? leg.depth.asks : leg.depth.bids;
    let remaining = qtyUnits;
    let weightedNotional = 0;
    for (const lvl of levels) {
      if (remaining <= 0n) break;
      const lvlQty = units(lvl.qty);
      if (lvlQty <= 0n) continue;
      const take = remaining < lvlQty ? remaining : lvlQty;
      weightedNotional += Number(fromUnits(take)) * Number(lvl.price);
      remaining -= take;
    }
    if (remaining > 0n) {
      return { ok: false, reason: 'insufficient_depth' };
    }
    basePrice = weightedNotional / Number(fromUnits(qtyUnits));
  } else {
    const topQtyStr = side === 'buy' ? leg.quote.askQty : leg.quote.bidQty;
    if (topQtyStr !== undefined && cmp(topQtyStr, fromUnits(qtyUnits)) < 0) {
      return { ok: false, reason: 'insufficient_depth' };
    }
    basePrice = Number(side === 'buy' ? leg.quote.ask : leg.quote.bid);
  }

  const slipFactor = execution.slippageBps / 10_000;
  const fillPrice = side === 'buy' ? basePrice * (1 + slipFactor) : basePrice * (1 - slipFactor);
  const qtyNum = Number(fromUnits(qtyUnits));
  const mult = contractMultiplierOf(leg.spec);
  const feeBps = maker ? execution.makerFeeBps : execution.takerFeeBps;
  const feeUsd = Math.abs(fillPrice * qtyNum * mult) * (feeBps / 10_000);
  // Adverse slippage relative to the L1 trigger price at signal time (nonnegative cost or price improvement).
  const adverseDelta = side === 'buy' ? (fillPrice - triggerPrice) : (triggerPrice - fillPrice);
  const slippageUsd = adverseDelta * qtyNum * mult;

  return { ok: true, fillPrice, feeUsd, slippageUsd };
}

function downsampleEquityCurve(points: readonly ReplayEquityPoint[], maxPoints: number): ReplayEquityPoint[] {
  if (points.length <= maxPoints) return [...points];
  const out: ReplayEquityPoint[] = [points[0]!];
  const inner = points.slice(1, -1);
  const buckets = Math.max(1, Math.floor((maxPoints - 2) / 2));
  const step = inner.length / buckets;
  for (let b = 0; b < buckets; b++) {
    const start = Math.floor(b * step);
    const end = Math.min(inner.length, Math.floor((b + 1) * step));
    if (start >= end) continue;
    let minPt = inner[start]!;
    let maxPt = inner[start]!;
    for (let i = start + 1; i < end; i++) {
      const pt = inner[i]!;
      if (pt.equityUsd < minPt.equityUsd) minPt = pt;
      if (pt.equityUsd > maxPt.equityUsd) maxPt = pt;
    }
    if (minPt === maxPt) {
      out.push(minPt);
    } else if (minPt.ts <= maxPt.ts) {
      out.push(minPt, maxPt);
    } else {
      out.push(maxPt, minPt);
    }
  }
  out.push(points.at(-1)!);
  return out;
}

export async function runReplaySimulation(options: RunReplayOptions): Promise<ReplayReport> {
  const startedWall = performance.now();
  const heapStart = process.memoryUsage().heapUsed;
  const maxEvents = options.limits?.maxEvents ?? DEFAULT_MAX_RUN_EVENTS;
  const maxElapsedMs = options.limits?.maxElapsedMs ?? DEFAULT_MAX_RUN_ELAPSED_MS;
  const maxHeapDeltaBytes = options.limits?.maxHeapDeltaBytes ?? DEFAULT_MAX_HEAP_DELTA_BYTES;
  const yieldEvery = Math.max(10, options.limits?.yieldEvery ?? YIELD_SLICE_EVENTS);

  const { dataset, strategy, execution, strategyParams, signal } = options;
  const events = dataset.events;

  const inputHash = computeReplayInputHash({
    datasetId: dataset.meta.datasetId,
    strategy: strategy.id,
    execution,
    strategyParams,
    events,
  });

  const legs = new Map<string, LegMarketSnapshot>();
  for (const spec of dataset.meta.instruments) {
    legs.set(legMapKey(spec.venue, spec.symbol), {
      venue: spec.venue,
      symbol: spec.symbol,
      spec,
      quote: null,
      depth: null,
      mark: null,
      funding: null,
    });
  }

  const ensureLeg = (venue: string, symbol: string): LegMarketSnapshot => {
    const key = legMapKey(venue, symbol);
    let snap = legs.get(key);
    if (!snap) {
      snap = {
        venue,
        symbol,
        spec: {
          venue,
          symbol,
          priceStep: '0.01',
          qtyStep: '0.001',
          minQty: '0.001',
          minNotional: '5',
          contractMultiplier: '1',
          quoteCurrency: 'USDT',
        },
        quote: null,
        depth: null,
        mark: null,
        funding: null,
      };
      legs.set(key, snap);
    }
    return snap;
  };

  const lastKnownQuotes = new Map<string, { bid: string; ask: string }>();
  const rejectionsByReason: Record<string, number> = {};
  let totalRejections = 0;
  const recordRejection = (reason: ReplayRejectionReason) => {
    rejectionsByReason[reason] = (rejectionsByReason[reason] ?? 0) + 1;
    totalRejections++;
  };

  const positions: OpenSimPosition[] = [];
  const pending: PendingOrderPair[] = [];
  const trades: ReplayTrade[] = [];
  const rawEquity: ReplayEquityPoint[] = [];

  let nextPosId = 1;
  let nextTradeId = 1;
  let closedTradeCount = 0;
  let winCount = 0;
  let lossCount = 0;
  let grossWinsUsd = 0;
  let grossLossesUsd = 0;
  let totalHoldMs = 0;
  // Online Welford mean & M2 over all closed trades (not truncated by MAX_REPORT_TRADES).
  let retMean = 0;
  let retM2 = 0;
  let realizedPnlUsd = 0;
  let totalGrossPnlUsd = 0;
  let totalFeeUsd = 0;
  let totalSlippageUsd = 0;
  let peakEquityUsd = execution.initialCapitalUsd;
  let maxDrawdownUsd = 0;
  let maxDrawdownPct = 0;
  let lastTradeCloseTs: number | null = null;
  let lastSimTs: number | null = null;
  const exactOpenPrices = new Map<number, { a: number; b: number }>();
  const activePendingCloseIds = new Set<number>();

  const recordClosedTradeStats = (netPnlUsd: number, holdMs: number) => {
    const roundedNet = roundMoney(netPnlUsd);
    closedTradeCount++;
    totalHoldMs += holdMs;
    if (roundedNet > 0) {
      winCount++;
      grossWinsUsd += roundedNet;
    } else if (roundedNet < 0) {
      lossCount++;
      grossLossesUsd += Math.abs(roundedNet);
    }
    if (execution.initialCapitalUsd > 0) {
      const r = roundedNet / execution.initialCapitalUsd;
      const delta = r - retMean;
      retMean += delta / closedTradeCount;
      const delta2 = r - retMean;
      retM2 += delta * delta2;
    }
  };

  const legKeys = ['legA', 'legB'] as const;
  const multiplier = (leg: PendingLegFill | OpenSimPosition['legA']) => {
    const snap = legs.get(legMapKey(leg.venue, leg.symbol));
    return snap ? contractMultiplierOf(snap.spec) : 1;
  };
  const mark = (leg: OpenSimPosition['legA']) => {
    if (leg.qty === '0') return 0;
    const key = legMapKey(leg.venue, leg.symbol);
    // Only valid, uncrossed quote events update this cache. A gap or a crossed top must not replace it.
    const q = lastKnownQuotes.get(key);
    return q ? Number(leg.side === 'buy' ? q.bid : q.ask) : Number(leg.openPrice);
  };
  const openingLeg = (leg: PendingLegFill) => ({
    venue: leg.venue, symbol: leg.symbol, side: leg.side,
    qty: leg.filledPrice === null ? '0' : fromUnits(leg.qtyUnits),
    openPrice: leg.filledPrice === null ? '' : formatPriceDecimal(leg.filledPrice),
    triggerPrice: formatPriceDecimal(leg.triggerPrice),
  });
  const openPosition = (item: PendingOrderPair) => {
    const filled = legKeys.map(key => item[key]).filter(leg => leg.filledPrice !== null);
    const pos: OpenSimPosition = {
      id: nextPosId++,
      direction: item.direction,
      openTs: Math.max(...filled.map(leg => leg.dueAt)),
      legA: openingLeg(item.legA), legB: openingLeg(item.legB),
      notionalUsd: filled.reduce((sum, leg) => sum + leg.filledPrice! * Number(fromUnits(leg.qtyUnits)) * multiplier(leg), 0) / filled.length,
      openFeeUsd: item.legA.feeUsd + item.legB.feeUsd,
      openSlippageUsd: item.legA.slippageUsd + item.legB.slippageUsd,
      entrySpread: item.spreadValue,
    };
    exactOpenPrices.set(pos.id, { a: item.legA.filledPrice ?? 0, b: item.legB.filledPrice ?? 0 });
    return pos;
  };

  // Completed trades are in realizedPnlUsd. Until settlement carry each fill and fee exactly once.
  const snapshotEquity = (ts: number) => {
    let unrealized = 0;
    let realized = realizedPnlUsd;
    for (const item of pending) {
      if (item.kind !== 'open') continue;
      for (const key of legKeys) {
        const leg = item[key];
        if (leg.filledPrice === null) continue;
        const opened = openingLeg(leg);
        realized -= leg.feeUsd;
        unrealized += (mark(opened) - leg.filledPrice) * (leg.side === 'buy' ? 1 : -1) * Number(opened.qty) * multiplier(leg);
      }
    }
    for (const pos of positions) {
      realized -= pos.openFeeUsd;
      const close = activePendingCloseIds.has(pos.id) ? pending.find(item => item.positionId === pos.id) : undefined;
      const exact = exactOpenPrices.get(pos.id)!;
      for (const key of legKeys) {
        const leg = pos[key];
        const completed = close?.[key];
        const open = key === 'legA' ? exact.a : exact.b;
        const pnl = ((completed?.filledPrice ?? mark(leg)) - open) * (leg.side === 'buy' ? 1 : -1) * Number(leg.qty) * multiplier(leg);
        if (completed && completed.filledPrice !== null) realized += pnl - completed.feeUsd;
        else unrealized += pnl;
      }
    }
    const equity = execution.initialCapitalUsd + realized + unrealized;
    if (equity > peakEquityUsd) peakEquityUsd = equity;
    const ddUsd = Math.max(0, peakEquityUsd - equity);
    const ddPct = peakEquityUsd > 0 ? (ddUsd / peakEquityUsd) * 100 : 0;
    if (ddUsd > maxDrawdownUsd) maxDrawdownUsd = ddUsd;
    if (ddPct > maxDrawdownPct) maxDrawdownPct = ddPct;
    rawEquity.push({
      ts,
      equityUsd: roundMoney(equity),
      realizedPnlUsd: roundMoney(realized),
      unrealizedPnlUsd: roundMoney(unrealized),
      drawdownPct: roundMetric(ddPct, 3),
    });
  };

  const closePosition = (pos: OpenSimPosition, ts: number, close?: PendingOrderPair, partialOpen?: PendingOrderPair) => {
    const exact = exactOpenPrices.get(pos.id)!;
    exactOpenPrices.delete(pos.id);
    activePendingCloseIds.delete(pos.id);
    const settleLeg = (key: typeof legKeys[number], open: number) => {
      const leg = pos[key];
      const fill = close?.[key];
      const price = fill?.filledPrice ?? mark(leg);
      const quantity = Number(leg.qty) * multiplier(leg);
      return {
        price,
        pnl: (price - open) * (leg.side === 'buy' ? 1 : -1) * quantity,
        fee: fill && fill.filledPrice !== null ? fill.feeUsd : price * quantity * execution.takerFeeBps / 10_000,
        trade: {
          venue: leg.venue, symbol: leg.symbol, side: leg.side, qty: leg.qty,
          openPrice: leg.openPrice, closePrice: leg.qty === '0' ? '' : formatPriceDecimal(price),
        },
      };
    };
    const a = settleLeg('legA', exact.a);
    const b = settleLeg('legB', exact.b);
    const grossPnlUsd = a.pnl + b.pnl;
    const feeUsd = pos.openFeeUsd + a.fee + b.fee;
    const netPnlUsd = grossPnlUsd - feeUsd;
    const slippageUsd = pos.openSlippageUsd + (close ? close.legA.slippageUsd + close.legB.slippageUsd : 0);
    const holdMs = ts - pos.openTs;
    realizedPnlUsd += netPnlUsd;
    totalGrossPnlUsd += grossPnlUsd;
    totalFeeUsd += feeUsd;
    totalSlippageUsd += slippageUsd;
    lastTradeCloseTs = ts;
    recordClosedTradeStats(netPnlUsd, holdMs);
    if (trades.length >= MAX_REPORT_TRADES) return;
    const complete = close && close.legA.filledPrice !== null && close.legB.filledPrice !== null;
    const partial = partialOpen ?? (!complete ? close : undefined);
    const filledLeg = partial && legKeys.find(key => partial[key].filledPrice !== null);
    const exitSpread = complete ? close.spreadValue : partialOpen ? null
      : strategy.computeExitSpread?.(a.price, b.price, pos) ?? computeDefaultExitSpread(strategy.id, strategyParams, a.price, b.price);
    trades.push({
      id: nextTradeId++, openTs: pos.openTs, closeTs: ts, holdMs, direction: pos.direction,
      legA: a.trade, legB: b.trade, notionalUsd: roundMoney(pos.notionalUsd),
      grossPnlUsd: roundMoney(grossPnlUsd), feeUsd: roundMoney(feeUsd),
      slippageUsd: roundMoney(slippageUsd), netPnlUsd: roundMoney(netPnlUsd),
      entrySpread: roundMetric(pos.entrySpread, 4),
      exitSpread: exitSpread === null ? null : roundMetric(exitSpread, 4),
      exitReason: complete ? close.exitReason! : 'end-of-stream',
      ...(partial && filledLeg ? { partialFill: { phase: partial.kind, filledLeg, filledAt: partial[filledLeg].dueAt } } : {}),
    });
  };

  const settlePendingUpTo = (upToTs: number) => {
    // Resolve the earliest due legs across all positions before advancing the clock.
    while (pending.length) {
      let ts = Infinity;
      for (const item of pending) {
        if (item.failed) continue;
        for (const key of legKeys) if (item[key].filledPrice === null) ts = Math.min(ts, item[key].dueAt);
      }
      if (ts > upToTs) break;
      for (const item of [...pending]) {
        if (item.failed) continue;
        for (const key of legKeys) {
          const leg = item[key];
          if (leg.filledPrice !== null || leg.dueAt !== ts) continue;
          const result = simulateLegFill(legs.get(legMapKey(leg.venue, leg.symbol)) ?? null, leg.side,
            leg.qtyUnits, ts, execution, leg.maker, leg.triggerPrice);
          if (!result.ok) {
            recordRejection(result.reason);
            item.failed = true;
          } else {
            leg.filledPrice = result.fillPrice;
            leg.feeUsd = result.feeUsd;
            leg.slippageUsd = result.slippageUsd;
          }
        }
        // A residual stays in pending, blocking repeat orders and preserving the actual fill for valuation.
        const fills = Number(item.legA.filledPrice !== null) + Number(item.legB.filledPrice !== null);
        if (fills === 1 || (!fills && !item.failed)) continue;
        pending.splice(pending.indexOf(item), 1);
        if (item.positionId !== undefined) activePendingCloseIds.delete(item.positionId);
        if (!fills) continue;
        if (item.kind === 'open') positions.push(openPosition(item));
        else {
          const idx = positions.findIndex(p => p.id === item.positionId);
          if (idx >= 0) closePosition(positions.splice(idx, 1)[0]!, ts, item);
        }
      }
      snapshotEquity(ts);
    }
  };

  const applyEvent = (ev: ReplayEvent) => {
    const leg = ensureLeg(ev.venue, ev.symbol);
    if (ev.type === 'quote') {
      const nextQuote: NonNullable<LegMarketSnapshot['quote']> = {
        bid: ev.bid,
        ask: ev.ask,
        ...(ev.bidQty !== undefined ? { bidQty: ev.bidQty } : {}),
        ...(ev.askQty !== undefined ? { askQty: ev.askQty } : {}),
        sourceTs: ev.sourceTs,
        recvTs: ev.recvTs,
        seq: ev.seq,
      };
      const valid = isValidBookTop(ev.bid, ev.ask);
      QUOTE_BOOK_VALID_CACHE.set(nextQuote, valid);
      leg.quote = nextQuote;
      if (valid) {
        lastKnownQuotes.set(legMapKey(ev.venue, ev.symbol), { bid: ev.bid, ask: ev.ask });
      }
    } else if (ev.type === 'depth') {
      const nextDepth: NonNullable<LegMarketSnapshot['depth']> = {
        bids: ev.bids,
        asks: ev.asks,
        sourceTs: ev.sourceTs,
        recvTs: ev.recvTs,
        seq: ev.seq,
      };
      DEPTH_BOOK_VALID_CACHE.set(nextDepth, isValidDepthBook(ev.bids, ev.asks));
      leg.depth = nextDepth;
    } else if (ev.type === 'mark') {
      leg.mark = {
        markPrice: ev.markPrice,
        ...(ev.indexPrice !== undefined ? { indexPrice: ev.indexPrice } : {}),
        sourceTs: ev.sourceTs,
        recvTs: ev.recvTs,
      };
    } else if (ev.type === 'funding') {
      leg.funding = {
        rate: ev.rate,
        intervalHours: ev.intervalHours,
        ...(ev.nextFundingTs !== undefined ? { nextFundingTs: ev.nextFundingTs } : {}),
        sourceTs: ev.sourceTs,
        recvTs: ev.recvTs,
      };
    } else if (ev.type === 'gap') {
      // Discontinuity clears cached book until fresh post-gap quotes arrive (never wipe a same-ms post-gap frame with seq > ev.seq).
      if (leg.quote && (leg.quote.recvTs < ev.recvTs || (leg.quote.recvTs === ev.recvTs && leg.quote.seq <= ev.seq))) {
        leg.quote = null;
      }
      if (leg.depth && (leg.depth.recvTs < ev.recvTs || (leg.depth.recvTs === ev.recvTs && leg.depth.seq <= ev.seq))) {
        leg.depth = null;
      }
    }
  };

  const handleIntent = (intent: StrategyIntent, nowTs: number) => {
    if (intent.kind === 'open') {
      if (pending.some(p => p.kind === 'open' || p.failed)) return;
      const legA = legs.get(legMapKey(intent.legA.venue, intent.legA.symbol)) ?? null;
      const legB = legs.get(legMapKey(intent.legB.venue, intent.legB.symbol)) ?? null;
      const windowErr = checkTwoLegWindow(legA, legB, nowTs, execution);
      if (windowErr) {
        recordRejection(windowErr);
        return;
      }
      const triggerA = Number(intent.legA.side === 'buy' ? legA!.quote!.ask : legA!.quote!.bid);
      const triggerB = Number(intent.legB.side === 'buy' ? legB!.quote!.ask : legB!.quote!.bid);
      const aligned = computeAlignedQuantities(
        legA!,
        legB!,
        intent.orderNotionalUsd,
        intent.equalQty,
        intent.batches,
        triggerA,
        triggerB,
      );
      if (!aligned.ok) {
        recordRejection(aligned.reason);
        return;
      }
      pending.push({
        kind: 'open',
        direction: intent.direction,
        spreadValue: intent.entrySpread,
        legA: {
          venue: intent.legA.venue,
          symbol: intent.legA.symbol,
          side: intent.legA.side,
          qtyUnits: aligned.qtyA,
          dueAt: nowTs + Math.max(0, intent.legA.delayMs),
          maker: intent.legA.maker,
          triggerPrice: triggerA,
          filledPrice: null,
          feeUsd: 0,
          slippageUsd: 0,
        },
        legB: {
          venue: intent.legB.venue,
          symbol: intent.legB.symbol,
          side: intent.legB.side,
          qtyUnits: aligned.qtyB,
          dueAt: nowTs + Math.max(0, intent.legB.delayMs),
          maker: intent.legB.maker,
          triggerPrice: triggerB,
          filledPrice: null,
          feeUsd: 0,
          slippageUsd: 0,
        },
        failed: false,
      });
      settlePendingUpTo(nowTs);
    } else {
      if (pending.some(p => p.kind === 'close' && p.positionId === intent.positionId)) return;
      const pos = positions.find(p => p.id === intent.positionId);
      if (!pos) return;
      const legA = legs.get(legMapKey(pos.legA.venue, pos.legA.symbol)) ?? null;
      const legB = legs.get(legMapKey(pos.legB.venue, pos.legB.symbol)) ?? null;
      const closeSideA: 'buy' | 'sell' = pos.legA.side === 'buy' ? 'sell' : 'buy';
      const closeSideB: 'buy' | 'sell' = pos.legB.side === 'buy' ? 'sell' : 'buy';
      if (!legA?.quote || !legB?.quote) {
        recordRejection('missing_quote');
        return;
      }
      if (!isQuoteTopValid(legA.quote) || !isQuoteTopValid(legB.quote)
        || (legHasFreshDepth(legA, nowTs, execution) && !isDepthBookValid(legA.depth))
        || (legHasFreshDepth(legB, nowTs, execution) && !isDepthBookValid(legB.depth))) {
        recordRejection('crossed_book');
        return;
      }
      const triggerA = Number(closeSideA === 'buy' ? legA.quote.ask : legA.quote.bid);
      const triggerB = Number(closeSideB === 'buy' ? legB.quote.ask : legB.quote.bid);
      activePendingCloseIds.add(pos.id);
      pending.push({
        kind: 'close',
        direction: pos.direction,
        positionId: pos.id,
        spreadValue: intent.exitSpread,
        exitReason: intent.exitReason,
        legA: {
          venue: pos.legA.venue,
          symbol: pos.legA.symbol,
          side: closeSideA,
          qtyUnits: units(pos.legA.qty),
          dueAt: nowTs + Math.max(0, intent.legADelayMs),
          maker: intent.legAMaker,
          triggerPrice: triggerA,
          filledPrice: null,
          feeUsd: 0,
          slippageUsd: 0,
        },
        legB: {
          venue: pos.legB.venue,
          symbol: pos.legB.symbol,
          side: closeSideB,
          qtyUnits: units(pos.legB.qty),
          dueAt: nowTs + Math.max(0, intent.legBDelayMs),
          maker: intent.legBMaker,
          triggerPrice: triggerB,
          filledPrice: null,
          feeUsd: 0,
          slippageUsd: 0,
        },
        failed: false,
      });
      settlePendingUpTo(nowTs);
    }
  };

  let status: 'completed' | 'aborted_limit' = 'completed';
  let abortReason: string | null = null;
  let processedEvents = 0;

  const sharedCtx: StrategyContext = {
    nowTs: 0,
    execution,
    positions,
    pendingCloseIds: activePendingCloseIds,
    lastTradeCloseTs: null,
    getLeg: (venue, symbol) => legs.get(legMapKey(venue, symbol)) ?? null,
    recordRejection,
  };

  if (events.length > 0) {
    snapshotEquity(events[0]!.recvTs);
  }

  for (let idx = 0; idx < events.length; idx++) {
    if (processedEvents >= maxEvents) {
      status = 'aborted_limit';
      abortReason = `触发单次事件上限（${maxEvents} 条），已优雅中止`;
      break;
    }
    if (idx > 0 && idx % yieldEvery === 0) {
      // Yield back to the Node event loop so live trading timers/HTTP stay responsive.
      await new Promise<void>(resolve => setImmediate(resolve));
      if (signal?.aborted) {
        status = 'aborted_limit';
        abortReason = '请求已取消或超时，已中止回放';
        break;
      }
      const elapsed = performance.now() - startedWall;
      if (elapsed > maxElapsedMs) {
        status = 'aborted_limit';
        abortReason = `超过单次回放耗时上限（${maxElapsedMs} ms），已优雅中止`;
        break;
      }
      const heapDelta = process.memoryUsage().heapUsed - heapStart;
      if (heapDelta > maxHeapDeltaBytes) {
        status = 'aborted_limit';
        abortReason = `超过单次回放内存增量上限（${Math.round(maxHeapDeltaBytes / (1024 * 1024))} MiB），已优雅中止`;
        break;
      }
    }

    const ev = events[idx]!;
    lastSimTs = ev.recvTs;

    // Settle any pending executions strictly due BEFORE this incoming event (no lookahead).
    if (pending.length > 0) {
      settlePendingUpTo(ev.recvTs - 1);
    }

    applyEvent(ev);
    processedEvents++;

    // Settle any pending executions due AT this timestamp.
    if (pending.length > 0) {
      settlePendingUpTo(ev.recvTs);
    }

    sharedCtx.nowTs = ev.recvTs;
    sharedCtx.lastTradeCloseTs = lastTradeCloseTs;

    const intent = strategy.onEvent(ev, sharedCtx);
    if (intent) {
      if (Array.isArray(intent)) {
        for (const item of intent) handleIntent(item, ev.recvTs);
      } else {
        handleIntent(intent as StrategyIntent, ev.recvTs);
      }
    }

    if (idx % 5 === 0) {
      snapshotEquity(ev.recvTs);
    }
  }

  // The last processed frame bounds the simulation, including an early stop. Never fill future legs.
  if (lastSimTs !== null) {
    for (const item of pending) {
      if (!item.failed) recordRejection('end_of_stream');
      if (item.kind !== 'open' || (item.legA.filledPrice === null && item.legB.filledPrice === null)) continue;
      closePosition(openPosition(item), lastSimTs, undefined, item);
    }
    for (const pos of positions) {
      closePosition(pos, lastSimTs, pending.find(item => item.positionId === pos.id));
    }
    positions.length = 0;
    pending.length = 0;
    snapshotEquity(lastSimTs);
  }

  const winRate = closedTradeCount > 0 ? roundMetric((winCount / closedTradeCount) * 100, 2) : 0;
  const profitFactor = grossLossesUsd > 0 ? roundMetric(grossWinsUsd / grossLossesUsd, 3) : null;
  const avgHoldMs = closedTradeCount > 0 ? Math.round(totalHoldMs / closedTradeCount) : 0;
  const startTs = events[0]?.recvTs ?? null;
  const spanMs = startTs !== null && lastSimTs !== null ? lastSimTs - startTs : 0;
  let sharpeRatio: number | null = null;
  if (closedTradeCount >= 2 && execution.initialCapitalUsd > 0 && spanMs > 0) {
    const variance = retM2 / (closedTradeCount - 1);
    const std = Math.sqrt(Math.max(0, variance));
    if (Number.isFinite(std) && std > ZERO_STD_EPS) {
      const tradesPerYear = closedTradeCount * (MS_PER_YEAR / spanMs);
      const annualized = (retMean / std) * Math.sqrt(tradesPerYear);
      if (Number.isFinite(annualized)) {
        sharpeRatio = roundMetric(annualized, 3);
      }
    }
  }
  const netPnlUsd = roundMoney(realizedPnlUsd);
  const returnPct = execution.initialCapitalUsd > 0
    ? roundMetric((netPnlUsd / execution.initialCapitalUsd) * 100, 3)
    : 0;
  const elapsedMs = Math.max(1, Math.round(performance.now() - startedWall));

  return {
    id: options.runId ?? randomUUID().replace(/-/g, '').slice(0, 16),
    createdAt: options.createdAt ?? Date.now(),
    datasetId: dataset.meta.datasetId,
    datasetTitle: dataset.meta.title,
    inputHash,
    strategy: strategy.id,
    execution: { ...execution },
    strategyParams,
    status,
    abortReason,
    elapsedMs,
    stats: {
      totalEvents: events.length,
      processedEvents,
      malformedLines: dataset.malformedLines,
      duplicateDropped: dataset.duplicateDropped,
      outOfOrderDropped: dataset.outOfOrderDropped,
      startTs: events[0]?.recvTs ?? null,
      endTs: lastSimTs,
      tradeCount: closedTradeCount,
      winCount,
      lossCount,
      winRate,
      grossPnlUsd: roundMoney(totalGrossPnlUsd),
      feeUsd: roundMoney(totalFeeUsd),
      slippageUsd: roundMoney(totalSlippageUsd),
      netPnlUsd,
      returnPct,
      maxDrawdownUsd: roundMoney(maxDrawdownUsd),
      maxDrawdownPct: roundMetric(maxDrawdownPct, 3),
      sharpeRatio,
      profitFactor,
      avgHoldMs,
      totalRejections,
      rejectionsByReason,
    },
    trades,
    equityCurve: downsampleEquityCurve(rawEquity, MAX_EQUITY_POINTS),
  };
}
