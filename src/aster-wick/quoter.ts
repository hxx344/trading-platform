// Bilateral far-out GTX ladder quoter with EMA basis smoothing, monotonic HTTP/WS order merging,
// strict Phase A->B cancel discipline, hysteresis re-quoting, momentum circuit breaker, and shadow book matching.
import { randomBytes } from 'node:crypto';
import { POST_ONLY_REJECT_CODE } from '../aster/client.ts';
import { VenueError } from '../connector.ts';
import {
  AsterOrderError,
  MAX_BATCH_ORDERS,
  type AsterDepth,
  type BatchOrderItemResult,
  type LimitOrderReport,
  type LimitOrderRequest,
  type ModifyLimitOrderRequest,
  type OpenOrderSummary,
} from '../aster/trading.ts';
import { add, cmp, floorToStep, isZero, min, mul, sub } from '../decimal.ts';
import type { AsterAggTrade, AsterBookTick } from './aster-feed.ts';
import type { BinanceBookFeed, MomentumMetrics } from './binance-feed.ts';
import type { WickStore } from './store.ts';
import {
  clampToPercentFilter,
  diffBps,
  midDecimal,
  priceAtOffsetBps,
  qtyFromNotional,
  WICK_ORDER_PREFIX,
  type LiveBookTick,
  type UniverseSymbolEntry,
  type WickConfig,
  type WickMode,
  type WickOrderRecord,
  type WickRecordingEventInput,
  type WickSymbolBudgetState,
} from './types.ts';

const EMA_ALPHA = 0.08;
const MAX_EMA_BASIS_BPS = 25;
const MIN_BARE_BOOK_SAFE_BPS = 15;
const MAX_CANCEL_CHECKS = 3;
const BASIS_POLL_BATCH_SIZE = 8;
const EMA_SAMPLE_MIN_INTERVAL_MS = 10_000;
const SHADOW_GTX_REJECT_LOG_INTERVAL_MS = 30_000;
const ASTER_WS_BOOK_FRESHNESS_MS = 30_000;
const BASIS_DYNAMIC_SAMPLE_TTL_MS = 120_000;
const BASIS_UNPAUSE_RATIO = 0.8;
const SHADOW_MIN_FILL_NOTIONAL_USD = '5';
const MODIFY_MAX_NOTIONAL_DRIFT_RATIO = 0.25;
const QUOTER_CONCURRENCY = 4;
const ALL_OPEN_CANCEL_COOLDOWN_MS = 5_000;
const ALL_OPEN_SETTLE_WAIT_MS = 100;
const INSUFFICIENT_MARGIN_REJECT_CODE = -2019;

export interface QuoteMarginBudgetInput {
  /** Max quote margin USD allowed when adding new symbols / sides (includes enter buffer). */
  enterBudgetUsd: number;
  /** Max quote margin USD allowed to retain already-quoted symbols (hysteresis band above enterBudgetUsd). */
  retainBudgetUsd: number;
  /** When false, no new placements are allowed; existing quotes may still be retained/maintained within retainBudgetUsd. */
  allowNewPlaces: boolean;
  /** 1 = single-sided max(buy, sell)/lev (one-way default); 2 = two-sided (buy+sell)/lev (conservative fallback). */
  quoteMarginFactor: 1 | 2;
  /** Resolve effective leverage for a symbol; returns null/undefined when unconfirmed (conservative fallback 1). */
  effectiveLeverageOf: (symbol: string) => number | null | undefined;
  /** Margin occupied by live catch orders in SQLite not currently tracked in quoter slots (conservative floor). */
  extraOccupiedMarginUsd?: number;
  /** Optional callback when any margin-budget trim cancel is enqueued. */
  onBudgetTrim?: () => void;
}

export function computeSymbolQuoteMarginUsd(
  buyNotionalUsd: number,
  sellNotionalUsd: number,
  effectiveLeverage: number | null | undefined,
  quoteMarginFactor: 1 | 2,
): number {
  const buy = Number.isFinite(buyNotionalUsd) && buyNotionalUsd > 0 ? buyNotionalUsd : 0;
  const sell = Number.isFinite(sellNotionalUsd) && sellNotionalUsd > 0 ? sellNotionalUsd : 0;
  if (buy === 0 && sell === 0) return 0;
  const lev = typeof effectiveLeverage === 'number' && Number.isFinite(effectiveLeverage) && effectiveLeverage >= 1
    ? effectiveLeverage
    : 1;
  return (quoteMarginFactor === 2 ? buy + sell : Math.max(buy, sell)) / lev;
}

const TERMINAL_ORDER_STATES = new Set<WickOrderRecord['status']>(['filled', 'canceled', 'expired', 'rejected']);

async function runBounded<T>(items: readonly T[], concurrency: number, fn: (item: T) => Promise<void>): Promise<void> {
  if (items.length === 0) return;
  let nextIdx = 0;
  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  await Promise.allSettled(Array.from({ length: workerCount }, async () => {
    while (nextIdx < items.length) {
      const item = items[nextIdx++]!;
      await fn(item);
    }
  }));
}

function chunkArray<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

export function isTerminalOrderStatus(status: WickOrderRecord['status']): boolean {
  return TERMINAL_ORDER_STATES.has(status);
}

// All wick orders are sent in one-way (BOTH) mode. The first verified report pins the venue order id.
export function assertWickReport(report: OpenOrderSummary | LimitOrderReport, original: WickOrderRecord | null, role: WickOrderRecord['role'], mode: WickMode): void {
  if (!report.clientOrderId || !report.orderId || !report.symbol || report.positionSide !== 'BOTH' ||
      cmp(report.quantity, '0') <= 0 || cmp(report.filledQuantity, '0') < 0 || cmp(report.filledQuantity, report.quantity) > 0 ||
      (report.status === 'filled' && cmp(report.filledQuantity, report.quantity) !== 0) ||
      ((report.status === 'new' || report.status === 'rejected') && !isZero(report.filledQuantity)) ||
      (original && (original.clientOrderId !== report.clientOrderId || original.role !== role || original.mode !== mode ||
        original.symbol !== report.symbol || original.side !== report.side || cmp(original.qty, report.quantity) !== 0 ||
        (original.exchangeOrderId !== null && original.exchangeOrderId !== report.orderId)))) {
    throw new Error('Aster 回报与原委托身份或累计数量不符');
  }
}

/** Cumulative fills only grow. Status and its exchange time are selected together, independently of fill pricing. */
export function mergeOrderMonotonic(
  existing: WickOrderRecord | null,
  incoming: Omit<WickOrderRecord, 'accountedQty'> & { accountedQty?: string },
  options?: { authoritativePrice?: boolean },
): WickOrderRecord {
  const eventAt = incoming.statusAt === undefined ? incoming.reportAt ?? null : incoming.statusAt;
  const incomingPriceAt = incoming.priceAt === undefined ? eventAt : incoming.priceAt;
  if (!existing) {
    return {
      ...incoming,
      accountedQty: incoming.accountedQty ?? '0',
      statusAt: eventAt,
      priceAt: incomingPriceAt,
    };
  }
  const growth = cmp(incoming.filledQty, existing.filledQty);
  const lastStatusAt = existing.statusAt === undefined ? existing.reportAt ?? null : existing.statusAt;
  const priorTerminal = isTerminalOrderStatus(existing.status);
  const terminal = isTerminalOrderStatus(incoming.status);
  let status = existing.status, statusAt = lastStatusAt;
  if (eventAt !== null && (lastStatusAt === null || eventAt > lastStatusAt)) {
    // A newer report below the known fill cannot settle this order, but an older terminal cannot clear its contradiction.
    status = growth < 0 ? 'unknown' : incoming.status;
    statusAt = eventAt;
  } else if (eventAt === lastStatusAt && growth >= 0) {
    if (incoming.status === 'unknown' && priorTerminal && growth === 0) {
      // Never downgrade a confirmed terminal order to synthetic `unknown` at equal exchange time and fill.
    } else if (existing.mode === 'shadow' && priorTerminal && !terminal && growth === 0) {
      // Never let an asynchronous shadow partial-fill callback reopen an already terminal shadow order at equal timestamp.
    } else if (growth > 0 || existing.exchangeOrderId === null || existing.mode === 'shadow' || !terminal || status === incoming.status) {
      status = incoming.status;
    } else if (priorTerminal) {
      status = 'unknown'; // Two different terminal dispositions at the same exchange time.
    }
    // At equal quantity/time an active observation blocks a contradictory terminal, in either arrival order.
  } else if (growth > 0 && (priorTerminal || status === 'new')) {
    status = 'unknown'; // An older report can raise the fill floor beyond a newer status's quantity.
  } else if (eventAt === null && incoming.exchangeOrderId && priorTerminal && !terminal && growth >= 0) {
    status = 'unknown'; // An undated open-order snapshot cannot certify which of the two states came last.
  }
  const priced = incoming.avgPrice !== null;
  const needsStatusCheck = !!existing.needsStatusCheck && !(eventAt !== null && (lastStatusAt === null || eventAt >= lastStatusAt)
    && growth >= 0 && incoming.exchangeOrderId && incoming.status === status);
  const usePrice = growth > 0 || (growth === 0 && priced &&
    (existing.avgPrice === null || (incoming.reportAt ?? 0) >= (existing.reportAt ?? 0)));

  // Monotonic resting limit price merge for in-place modify:
  // - Authoritative modify/query receipts accept price when incomingPriceAt >= existingPriceAt (no synthetic +1ms clock skew).
  // - Regular WS/open-order observations only update price when strictly newer than existing priceAt (undated never overwrites).
  const existingPriceAt = existing.priceAt === undefined ? lastStatusAt : existing.priceAt;
  const validLimitPrice = typeof incoming.price === 'string' && incoming.price.length > 0 && cmp(incoming.price, '0') > 0;
  let limitPrice = existing.price;
  let anchorPrice = existing.anchorPrice;
  let targetBps = existing.targetBps;
  let priceAt = existingPriceAt;
  if (options?.authoritativePrice && validLimitPrice) {
    if (incomingPriceAt === null || existingPriceAt === null || incomingPriceAt >= existingPriceAt) {
      limitPrice = incoming.price;
      if (incoming.anchorPrice && cmp(incoming.anchorPrice, '0') > 0) anchorPrice = incoming.anchorPrice;
      if (Number.isFinite(incoming.targetBps) && incoming.targetBps > 0) targetBps = incoming.targetBps;
      priceAt = incomingPriceAt ?? existingPriceAt;
    }
  } else if (validLimitPrice && incomingPriceAt !== null && (existingPriceAt === null || incomingPriceAt > existingPriceAt)) {
    limitPrice = incoming.price;
    if (incoming.anchorPrice && cmp(incoming.anchorPrice, '0') > 0) anchorPrice = incoming.anchorPrice;
    if (Number.isFinite(incoming.targetBps) && incoming.targetBps > 0) targetBps = incoming.targetBps;
    priceAt = incomingPriceAt;
  }

  return {
    ...existing,
    exchangeOrderId: incoming.exchangeOrderId || existing.exchangeOrderId,
    price: limitPrice,
    anchorPrice,
    targetBps,
    priceAt,
    filledQty: growth > 0 ? incoming.filledQty : existing.filledQty,
    avgPrice: usePrice ? incoming.avgPrice : existing.avgPrice,
    reportAt: usePrice ? (priced ? incoming.reportAt ?? null : null) : existing.reportAt,
    statusAt,
    needsStatusCheck,
    status,
    positionId: incoming.positionId ?? existing.positionId,
    updatedAt: Math.max(existing.updatedAt, incoming.updatedAt),
    closedAt: !needsStatusCheck && isTerminalOrderStatus(status) ? existing.closedAt ?? incoming.closedAt ?? incoming.updatedAt : null,
  };
}

// An open-order snapshot carries state and cumulative quantity even when it contains no execution price.
export function recordWickOpenSnapshot(store: WickStore, open: OpenOrderSummary, original: WickOrderRecord, at: number): WickOrderRecord {
  const current = store.getOrder(original.clientOrderId) ?? original;
  assertWickReport(open, current, original.role, 'live');
  const merged = mergeOrderMonotonic(current, {
    ...current, exchangeOrderId: open.orderId,
    price: open.price ?? current.price,
    priceAt: open.price !== null ? (open.updateTime ?? null) : (current.priceAt ?? null),
    filledQty: open.filledQuantity, avgPrice: null, reportAt: null,
    statusAt: open.updateTime ?? null, status: open.status, updatedAt: at, closedAt: null,
  });
  if (current.status !== merged.status || current.statusAt !== merged.statusAt || current.closedAt !== merged.closedAt ||
      current.needsStatusCheck !== merged.needsStatusCheck || current.exchangeOrderId !== merged.exchangeOrderId ||
      current.price !== merged.price || current.priceAt !== merged.priceAt ||
      cmp(current.filledQty, merged.filledQty) !== 0) store.upsertOrder(merged);
  return merged;
}

export interface QuoterAsterApi {
  placeLimit(accountId: string, request: LimitOrderRequest, options: { signal: AbortSignal; beforeSend: () => void }): Promise<LimitOrderReport>;
  cancelOrder(accountId: string, symbol: string, clientOrderId: string, options: { signal: AbortSignal; beforeSend: () => void; urgent?: boolean }): Promise<{ missing: true } | LimitOrderReport>;
  queryOrder(accountId: string, symbol: string, clientOrderId: string, options: { signal: AbortSignal }): Promise<LimitOrderReport | null>;
  depth(symbol: string, limit: number, options: { signal: AbortSignal }): Promise<AsterDepth>;
  modifyLimit?(accountId: string, request: ModifyLimitOrderRequest, options: { signal: AbortSignal; beforeSend: () => void; urgent?: boolean }): Promise<{ missing: true } | LimitOrderReport>;
  placeBatchLimit?(accountId: string, requests: readonly LimitOrderRequest[], options: { signal: AbortSignal; beforeSend: () => void }): Promise<BatchOrderItemResult[]>;
  modifyBatchLimit?(accountId: string, requests: readonly ModifyLimitOrderRequest[], options: { signal: AbortSignal; beforeSend: () => void; urgent?: boolean }): Promise<BatchOrderItemResult[]>;
  cancelAllOpenOrders?(accountId: string, symbol: string, options: { signal: AbortSignal; beforeSend: () => void }): Promise<void>;
}

export interface QuoterFillEvent {
  clientOrderId: string;
  exchangeOrderId: string | null;
  symbol: string;
  side: 'buy' | 'sell';
  filledQty: string;
  quantity?: string;
  avgPrice: string | null;
  reportAt?: number;
  statusAt?: number | null;
  status: WickOrderRecord['status'];
  tradeTime: number;
  receivedAt: number;
  mode: WickMode;
}

export interface QuoterDeps {
  asterAccountId: string;
  aster: QuoterAsterApi;
  feed: BinanceBookFeed;
  getAsterBook?: (symbol: string, maxAgeMs?: number) => { bid: string; ask: string; mid: string; bidQty?: string | null; askQty?: string | null } | null;
  store: WickStore;
  onFill: (fill: QuoterFillEvent) => void;
  onRecordEvent?: (ev: WickRecordingEventInput) => void;
  onHaltRequired?: (reason: string) => void;
  /** Returns true only when it is safe to call DELETE /fapi/v3/allOpenOrders on `symbol` (no live unwind orders or active live positions). */
  canCancelAllOnSymbol?: (symbol: string) => boolean;
  /** Invoked when a catch slot reaches terminal state so the engine can wake up early for Phase B re-quoting. */
  onSlotReleased?: (symbol: string) => void;
  /** Invoked when Aster rejects a live catch order with -2019 (Margin is insufficient). */
  onInsufficientMargin?: (symbol: string) => void;
  /** Invoked once all trimmed live catch slots have settled to terminal state (sync cancelOrder or async allOpenOrders/pendingCancel). */
  onBudgetTrimSettled?: () => void;
  now?: () => number;
}

interface QuoteSlot {
  key: string;
  symbol: string;
  side: 'buy' | 'sell';
  tier: 1;
  order: WickOrderRecord | null;
  /** True while Phase A cancel, in-place modify, or Phase B place HTTP call is in flight (never cleared by WS callback). */
  inFlight: boolean;
  /** Planned notional USD while a Phase B place HTTP call is in flight (counted conservatively in margin budget, L091). */
  inFlightNotionalUsd: number;
  /** True once a cancel or unknown place awaits confirmed terminal state before Phase B replacement. */
  awaitingCancelTerminal: boolean;
  /** True if a cancel was requested while a place/modify HTTP call was still in flight (Round-2 P0-1). */
  pendingCancel: boolean;
  /** Monotonic token incremented per order creation to prevent stale HTTP replies resurrecting closed slots. */
  opToken: number;
  /** Failed attempts to prove the outstanding cancel reached a terminal state. */
  cancelChecks: number;
  /** L203: first timestamp when cancellation was initiated for `cancelOrderId` (preserved across rate-limit retries). */
  cancelStartedAt: number | null;
  cancelOrderId: string | null;
  cancelUrgent: boolean;
  lastCancelAttemptAt: number;
  lastActionAt: number;
  commonQtyStep: string | null;
  minQty: string | null;
  minNotional: string | null;
}

interface PendingPlaceTask {
  slot: QuoteSlot;
  price: string;
  qty: string;
  anchorPrice: string;
  targetBps: number;
  tickSize: string;
  bookFreshnessMs: number;
  symbolBookFreshnessMs: number;
  shrinkTriggerBps: number;
  btc1mCrashBps: number;
  plannedBtcCrash: boolean;
}

interface PendingModifyTask {
  slot: QuoteSlot;
  order: WickOrderRecord;
  price: string;
  anchorPrice: string;
  targetBps: number;
  tickSize: string;
  urgent: boolean;
  reason: string;
  bookFreshnessMs: number;
  symbolBookFreshnessMs: number;
  shrinkTriggerBps: number;
  btc1mCrashBps: number;
  plannedBtcCrash: boolean;
}

interface PendingCancelTask {
  slot: QuoteSlot;
  urgent: boolean;
  reason: string;
}

export interface QuoteSlotSummary {
  symbol: string;
  side: 'buy' | 'sell';
  tier: 1;
  clientOrderId: string | null;
  price: string | null;
  qty: string | null;
  targetBps: number | null;
  liveDistanceBps: number | null;
  status: string;
}

type SymbolSlotTuple = [
  QuoteSlot | undefined,
  QuoteSlot | undefined,
];

function makeOrderId(role: 'c' | 'u', tier: number): string {
  return `${WICK_ORDER_PREFIX}${role}${tier}-${randomBytes(6).toString('hex')}`;
}

export class WickQuoter {
  private readonly asterAccountId: string;
  private readonly aster: QuoterAsterApi;
  private readonly feed: BinanceBookFeed;
  private readonly getAsterBook?: (symbol: string, maxAgeMs?: number) => { bid: string; ask: string; mid: string; bidQty?: string | null; askQty?: string | null } | null;
  private readonly store: WickStore;
  private readonly onFill: (fill: QuoterFillEvent) => void;
  private readonly onRecordEvent?: (ev: WickRecordingEventInput) => void;
  private readonly onHaltRequired?: (reason: string) => void;
  private readonly canCancelAllOnSymbol: (symbol: string) => boolean;
  private readonly onSlotReleased?: (symbol: string) => void;
  private readonly onInsufficientMargin?: (symbol: string) => void;
  private readonly onBudgetTrimSettled?: () => void;
  private readonly now: () => number;

  private readonly slots = new Map<string, QuoteSlot>();
  private readonly slotsBySymbol = new Map<string, SymbolSlotTuple>();
  private readonly orderToSlot = new Map<string, string>();
  private readonly lastBudgetStates = new Map<string, WickSymbolBudgetState>();
  private readonly pendingTrimSlotKeys = new Set<string>();
  private trimBatchInProgress = false;
  private lastQuoteMutationAt = 0;
  private readonly emaBasis = new Map<string, number>();
  private readonly lastEmaSampleAt = new Map<string, number>();
  private readonly basisSamples = new Map<string, { at: number; rawBps: number; absBps: number }[]>();
  /** Latches dynamic basis pause per scan epoch (`symbol -> scannedAt`) so expiry fails closed until calm hysteresis confirms. */
  private readonly dynamicBasisPaused = new Map<string, number>();
  private readonly lastShadowRejectLogAt = new Map<string, number>();
  private readonly momentumCool = new Map<string, { buyUntil: number; sellUntil: number }>();
  private readonly refreshStamps: number[] = [];
  private readonly inFlightOps = new Set<Promise<unknown>>();
  private readonly lastAllOpenCancelAt = new Map<string, number>();
  private readonly terminalWaiters = new Set<() => void>();
  private cancelAllEpoch = 0;
  private basisCursor = 0;
  private pausedBasisCursor = 0;

  constructor(deps: QuoterDeps) {
    this.asterAccountId = deps.asterAccountId;
    this.aster = deps.aster;
    this.feed = deps.feed;
    this.getAsterBook = deps.getAsterBook;
    this.store = deps.store;
    this.onFill = deps.onFill;
    this.onRecordEvent = deps.onRecordEvent;
    this.onHaltRequired = deps.onHaltRequired;
    this.canCancelAllOnSymbol = deps.canCancelAllOnSymbol ?? (() => false);
    this.onSlotReleased = deps.onSlotReleased;
    this.onInsufficientMargin = deps.onInsufficientMargin;
    this.onBudgetTrimSettled = deps.onBudgetTrimSettled;
    this.now = deps.now ?? Date.now;
  }

  hasUnsettledLiveSlots(): boolean {
    for (const slot of this.slots.values()) {
      if (slot.inFlight || slot.awaitingCancelTerminal || slot.pendingCancel) return true;
    }
    return false;
  }

  getLastQuoteMutationAt(): number {
    return this.lastQuoteMutationAt;
  }

  private markLiveQuoteMutation(): void {
    const t = this.now();
    if (t > this.lastQuoteMutationAt) this.lastQuoteMutationAt = t;
  }

  private settleTrimSlot(slotKey: string): void {
    if (this.pendingTrimSlotKeys.delete(slotKey) && !this.trimBatchInProgress && this.pendingTrimSlotKeys.size === 0) {
      try { this.onBudgetTrimSettled?.(); } catch { /* ignore */ }
    }
  }

  getSymbolBudgetState(symbol: string): WickSymbolBudgetState | undefined {
    return this.lastBudgetStates.get(symbol);
  }

  getBudgetStateCounts(): { skipped: number; trimmed: number } {
    let skipped = 0;
    let trimmed = 0;
    for (const st of this.lastBudgetStates.values()) {
      if (st === 'budget_skipped') skipped++;
      else if (st === 'budget_trimmed') trimmed++;
    }
    return { skipped, trimmed };
  }

  private slotOccupiedNotionalUsd(slot: QuoteSlot | undefined): number {
    if (!slot) return 0;
    const orderNotional = slot.order ? Number(mul(slot.order.qty, slot.order.price)) : 0;
    const safeOrder = Number.isFinite(orderNotional) && orderNotional > 0 ? orderNotional : 0;
    const safeInFlight = slot.inFlight && Number.isFinite(slot.inFlightNotionalUsd) && slot.inFlightNotionalUsd > 0
      ? slot.inFlightNotionalUsd
      : 0;
    return Math.max(safeOrder, safeInFlight);
  }

  private symbolOccupiedMarginUsd(
    symbol: string,
    effectiveLeverageOf: (symbol: string) => number | null | undefined,
    quoteMarginFactor: 1 | 2,
  ): number {
    const tuple = this.slotsBySymbol.get(symbol);
    if (!tuple) return 0;
    return computeSymbolQuoteMarginUsd(
      this.slotOccupiedNotionalUsd(tuple[0]),
      this.slotOccupiedNotionalUsd(tuple[1]),
      effectiveLeverageOf(symbol),
      quoteMarginFactor,
    );
  }

  /** Compute conservative live/in-flight catch quote margin across all tracked slots plus any unindexed active DB catch orders. */
  computeOccupiedMarginUsd(
    quoteMarginFactor: 1 | 2,
    effectiveLeverageOf: (symbol: string) => number | null | undefined,
    activeLiveOrders?: readonly WickOrderRecord[],
  ): number {
    const bySymbol = new Map<string, { buy: number; sell: number }>();
    const addSide = (symbol: string, side: 'buy' | 'sell', notional: number) => {
      if (!(notional > 0)) return;
      let pair = bySymbol.get(symbol);
      if (!pair) {
        pair = { buy: 0, sell: 0 };
        bySymbol.set(symbol, pair);
      }
      if (side === 'buy') pair.buy += notional;
      else pair.sell += notional;
    };
    const trackedIds = new Set<string>();
    for (const [symbol, tuple] of this.slotsBySymbol.entries()) {
      const buyNotional = this.slotOccupiedNotionalUsd(tuple[0]);
      const sellNotional = this.slotOccupiedNotionalUsd(tuple[1]);
      if (tuple[0]?.order) trackedIds.add(tuple[0].order.clientOrderId);
      if (tuple[1]?.order) trackedIds.add(tuple[1].order.clientOrderId);
      if (buyNotional > 0) addSide(symbol, 'buy', buyNotional);
      if (sellNotional > 0) addSide(symbol, 'sell', sellNotional);
    }
    if (activeLiveOrders) {
      for (const ord of activeLiveOrders) {
        if (ord.role !== 'catch' || ord.mode !== 'live' || trackedIds.has(ord.clientOrderId)) continue;
        const n = Number(mul(ord.qty, ord.price));
        if (Number.isFinite(n) && n > 0) addSide(ord.symbol, ord.side, n);
      }
    }
    let total = 0;
    for (const [symbol, pair] of bySymbol.entries()) {
      total += computeSymbolQuoteMarginUsd(pair.buy, pair.sell, effectiveLeverageOf(symbol), quoteMarginFactor);
    }
    return total;
  }

  private emitRecord(ev: WickRecordingEventInput): void {
    try { this.onRecordEvent?.(ev); } catch { /* recording must never affect quoting */ }
  }

  getEmaBasisMap(): ReadonlyMap<string, number> {
    return this.emaBasis;
  }

  getMomentumCoolUntil(symbol: string): number | null {
    const entry = this.momentumCool.get(symbol);
    if (!entry) return null;
    const at = this.now();
    const maxUntil = Math.max(entry.buyUntil, entry.sellUntil);
    return maxUntil > at ? maxUntil : null;
  }

  /** Update smoothed basis from an Aster mid vs fresh Binance mid (clamped [-25, +25] bps). */
  observeAsterMid(symbol: string, asterMid: string, binanceMid: string): number {
    const rawBps = diffBps(asterMid, binanceMid);
    if (!Number.isFinite(rawBps)) return this.emaBasis.get(symbol) ?? 0;
    const at = this.now();
    const clampedSample = Math.max(-MAX_EMA_BASIS_BPS, Math.min(MAX_EMA_BASIS_BPS, rawBps));
    const prev = this.emaBasis.get(symbol);
    const next = prev === undefined ? clampedSample : prev * (1 - EMA_ALPHA) + clampedSample * EMA_ALPHA;
    const rounded = Number(Math.max(-MAX_EMA_BASIS_BPS, Math.min(MAX_EMA_BASIS_BPS, next)).toFixed(2));
    this.emaBasis.set(symbol, rounded);
    this.lastEmaSampleAt.set(symbol, at);
    const prevSamples = this.basisSamples.get(symbol);
    const lastSample = prevSamples?.at(-1);
    const sample = { at, rawBps, absBps: Math.abs(rawBps) };
    if (!lastSample || at < lastSample.at) {
      this.basisSamples.set(symbol, [sample]);
    } else if (at - lastSample.at >= EMA_SAMPLE_MIN_INTERVAL_MS) {
      const nextSamples = prevSamples!.length >= 3
        ? [...prevSamples!.slice(-2), sample]
        : [...prevSamples!, sample];
      this.basisSamples.set(symbol, nextSamples);
    }
    return rounded;
  }

  /** Return the latest fresh post-scan signed basis (bps) for UI visibility, or null when absent/expired. */
  getFreshLiveBasisBps(symbol: string, scannedAt = 0): number | null {
    const samples = this.basisSamples.get(symbol);
    if (!samples?.length) return null;
    const at = this.now();
    const last = samples.at(-1)!;
    if (last.at <= scannedAt || last.at > at || at - last.at > BASIS_DYNAMIC_SAMPLE_TTL_MS) return null;
    return Number(last.rawBps.toFixed(2));
  }

  /**
   * Resolve effective basisPaused combining scan snapshot with fresh post-scan 10s-spaced basis samples:
   * - Fail-closed once paused (either by scan or dynamically latched): only unpauses after 2 consecutive fresh calm samples (<= 0.8 * maxLiveBasisBps)
   * - Pauses an active symbol only after 3 consecutive wide samples (> maxLiveBasisBps, >=20s) so 1-5s wicks never cancel quotes
   * - A newer scan epoch (`scannedAt` changed) supersedes prior dynamic pause latches
   */
  isBasisPaused(entry: UniverseSymbolEntry, config: WickConfig, scannedAt = 0): boolean {
    const dynScanAt = this.dynamicBasisPaused.get(entry.symbol);
    if (dynScanAt !== undefined && dynScanAt !== scannedAt) {
      this.dynamicBasisPaused.delete(entry.symbol);
    }
    const latched = this.dynamicBasisPaused.get(entry.symbol) === scannedAt;
    const samples = this.basisSamples.get(entry.symbol);
    const at = this.now();
    const fresh = samples
      ? samples.filter(s => s.at > scannedAt && s.at <= at && at - s.at <= BASIS_DYNAMIC_SAMPLE_TTL_MS)
      : [];
    const resumeCap = config.maxLiveBasisBps * BASIS_UNPAUSE_RATIO;
    if (entry.basisPaused || latched) {
      if (fresh.length >= 2 && fresh.slice(-2).every(s => s.absBps <= resumeCap)) {
        if (latched) this.dynamicBasisPaused.delete(entry.symbol);
        return false;
      }
      return true;
    }
    if (fresh.length >= 3 && fresh.slice(-3).every(s => s.absBps > config.maxLiveBasisBps)) {
      this.dynamicBasisPaused.set(entry.symbol, scannedAt);
      return true;
    }
    return false;
  }

  /**
   * Handle an Aster public `@bookTicker` frame:
   * 1. Throttled EMA basis sampling (>= 10s/symbol) against fresh Binance book so high-frequency ticks never chase a wick.
   * 2. In shadow mode only (when allowShadowFill is true), trigger virtual fills on cross-book BBO touch.
   */
  handleAsterBookTicker(tick: AsterBookTick, config: WickConfig, mode: WickMode, allowShadowFill: boolean): void {
    const at = this.now();
    const lastSample = this.lastEmaSampleAt.get(tick.symbol);
    if (lastSample === undefined || at < lastSample || at - lastSample >= EMA_SAMPLE_MIN_INTERVAL_MS) {
      const binTick = this.feed.getFreshBook(tick.symbol, config.bookFreshnessMs, config.symbolBookFreshnessMs);
      if (binTick) this.observeAsterMid(tick.symbol, tick.mid, binTick.mid);
    }

    if (mode !== 'shadow' || !allowShadowFill) return;
    const symSlots = this.slotsBySymbol.get(tick.symbol);
    if (!symSlots) return;
    for (let i = 0; i < 2; i++) {
      const slot = symSlots[i];
      if (!slot?.order || slot.order.mode !== 'shadow') continue;
      const hit = slot.side === 'buy'
        ? cmp(tick.ask, slot.order.price) <= 0
        : cmp(tick.bid, slot.order.price) >= 0;
      if (!hit) continue;
      const availableQty = slot.side === 'buy' ? tick.askQty : tick.bidQty;
      if (!availableQty || cmp(availableQty, '0') <= 0) continue;
      this.tryFillShadowSlot(slot, slot.order.price, tick.eventTime || at, at, availableQty, {
        source: 'bookTicker',
        asterBid: tick.bid,
        asterAsk: tick.ask,
        asterBidQty: tick.bidQty ?? null,
        asterAskQty: tick.askQty ?? null,
      });
    }
  }

  /**
   * Handle an Aster public `@aggTrade` frame for shadow mode only (NEVER updates emaBasis and NEVER touches live orders).
   * Buy resting limit order fills if trade price < order price, or == order price when buyer was maker (m !== false).
   * Sell resting limit order fills if trade price > order price, or == order price when buyer was taker (m !== true).
   */
  handleAsterAggTrade(trade: AsterAggTrade, mode: WickMode, allowShadowFill: boolean): void {
    if (mode !== 'shadow' || !allowShadowFill) return;
    const symSlots = this.slotsBySymbol.get(trade.symbol);
    if (!symSlots) return;
    const at = this.now();
    for (let i = 0; i < 2; i++) {
      const slot = symSlots[i];
      if (!slot?.order || slot.order.mode !== 'shadow') continue;
      const priceCmp = cmp(trade.price, slot.order.price);
      const hit = slot.side === 'buy'
        ? priceCmp < 0 || (priceCmp === 0 && trade.isBuyerMaker !== false)
        : priceCmp > 0 || (priceCmp === 0 && trade.isBuyerMaker !== true);
      if (!hit) continue;
      if (!trade.qty || cmp(trade.qty, '0') <= 0) continue;
      this.tryFillShadowSlot(slot, slot.order.price, trade.tradeTime || at, at, trade.qty, {
        source: 'aggTrade',
        aggTradeId: trade.aggTradeId,
        tradePrice: trade.price,
        tradeQty: trade.qty,
        tradeNotionalUsd: Number(mul(trade.price, trade.qty)),
        isBuyerMaker: trade.isBuyerMaker,
      });
    }
  }

  /** Compute fair anchor price = binMid * (1 + emaBasisBps / 10000). */
  anchorPriceFor(symbol: string, binTick: LiveBookTick, tickSize: string): string {
    const basis = this.emaBasis.get(symbol) ?? 0;
    return priceAtOffsetBps(binTick.mid, basis, tickSize, 'floor');
  }

  /** Evaluate momentum on every Binance book tick; urgently cancels tier-1 on adverse spike. */
  handleBookTick(tick: LiveBookTick, momentum: MomentumMetrics, config: WickConfig, mode: WickMode, allowQuoting: boolean, signal: AbortSignal): void {
    if (!allowQuoting) return;
    const at = this.now();
    const cooldownMs = config.momentumCooldownSec * 1_000;
    let entry = this.momentumCool.get(tick.symbol);

    // Downward momentum threatens BUY catch orders (tier 1)
    if (momentum.change1sBps <= -config.momentum1sBps || momentum.change5sBps <= -config.momentum5sBps) {
      if (!entry) { entry = { buyUntil: 0, sellUntil: 0 }; this.momentumCool.set(tick.symbol, entry); }
      const freshTrigger = entry.buyUntil <= at;
      entry.buyUntil = Math.max(entry.buyUntil, at + cooldownMs);
      if (freshTrigger) {
        this.store.insertTelemetry({
          at, mode, kind: 'momentum_cancel', symbol: tick.symbol,
          wsDelayMs: null, prepMs: null, roundTripMs: null, expectedSlipBps: null, actualSlipBps: null,
          note: `下行动量触发撤近档买单 (1s=${momentum.change1sBps.toFixed(1)}bps, 5s=${momentum.change5sBps.toFixed(1)}bps)`,
        });
        if (mode === 'shadow') {
          this.emitRecord({
            at,
            symbol: tick.symbol,
            kind: 'momentum_cancel',
            side: 'buy',
            tier: 1,
            basisBps: this.emaBasis.get(tick.symbol) ?? null,
            mom1sBps: momentum.change1sBps,
            mom5sBps: momentum.change5sBps,
            btc60sBps: this.feed.getMomentum('BTCUSDT').range60sBps,
            detail: { direction: 'down', cooldownSec: config.momentumCooldownSec, binMid: tick.mid },
          });
        }
      }
      void this.cancelSlot(this.slotKey(tick.symbol, 'buy'), mode, signal, true, 'momentum_down').catch(() => undefined);
    }

    // Upward momentum threatens SELL catch orders
    if (momentum.change1sBps >= config.momentum1sBps || momentum.change5sBps >= config.momentum5sBps) {
      if (!entry) { entry = { buyUntil: 0, sellUntil: 0 }; this.momentumCool.set(tick.symbol, entry); }
      const freshTrigger = entry.sellUntil <= at;
      entry.sellUntil = Math.max(entry.sellUntil, at + cooldownMs);
      if (freshTrigger) {
        this.store.insertTelemetry({
          at, mode, kind: 'momentum_cancel', symbol: tick.symbol,
          wsDelayMs: null, prepMs: null, roundTripMs: null, expectedSlipBps: null, actualSlipBps: null,
          note: `上行动量触发撤近档卖单 (1s=${momentum.change1sBps.toFixed(1)}bps, 5s=${momentum.change5sBps.toFixed(1)}bps)`,
        });
        if (mode === 'shadow') {
          this.emitRecord({
            at,
            symbol: tick.symbol,
            kind: 'momentum_cancel',
            side: 'sell',
            tier: 1,
            basisBps: this.emaBasis.get(tick.symbol) ?? null,
            mom1sBps: momentum.change1sBps,
            mom5sBps: momentum.change5sBps,
            btc60sBps: this.feed.getMomentum('BTCUSDT').range60sBps,
            detail: { direction: 'up', cooldownSec: config.momentumCooldownSec, binMid: tick.mid },
          });
        }
      }
      void this.cancelSlot(this.slotKey(tick.symbol, 'sell'), mode, signal, true, 'momentum_up').catch(() => undefined);
    }

    // Consistent anchor basis metric (P1-3): prevent false-positive cancel storms on high-basis coins,
    // while still pulling immediately if bare book approaches within MIN_BARE_BOOK_SAFE_BPS.
    const symSlots = this.slotsBySymbol.get(tick.symbol);
    if (!symSlots) return;
    const midNum = Number(tick.mid);
    const basis = this.emaBasis.get(tick.symbol) ?? 0;
    const rawAnchorNum = midNum * (1 + basis / 10_000);
    const anchorNum = Number.isFinite(rawAnchorNum) && rawAnchorNum > 0 ? rawAnchorNum : midNum;

    for (let i = 0; i < 2; i++) {
      const slot = symSlots[i];
      if (!slot?.order || slot.inFlight || slot.awaitingCancelTerminal) continue;
      const ordPriceNum = Number(slot.order.price);
      const anchorDistBps = this.orderDistanceBpsNum(ordPriceNum, anchorNum, slot.side);
      const bareDistBps = this.orderDistanceBpsNum(ordPriceNum, midNum, slot.side);
      if (anchorDistBps < slot.order.targetBps - config.shrinkTriggerBps || bareDistBps < MIN_BARE_BOOK_SAFE_BPS) {
        void this.cancelSlot(slot.key, mode, signal, true, 'shrink_guard').catch(() => undefined);
      }
    }
  }

  /** Reconcile all desired single-level catch quote slots against active universe, margin budget, risk caps, and hysteresis. */
  async reconcileAll(params: {
    universe: readonly UniverseSymbolEntry[];
    universeScannedAt?: number;
    config: WickConfig;
    mode: WickMode;
    canOpenNew: boolean;
    blockedSymbols: ReadonlySet<string>;
    marginBudget?: QuoteMarginBudgetInput | null;
    signal: AbortSignal;
  }): Promise<void> {
    const { universe, universeScannedAt = 0, config, mode, canOpenNew, blockedSymbols, marginBudget = null, signal } = params;
    const startCancelEpoch = this.cancelAllEpoch;
    const at = this.now();
    const activeBySymbol = new Map(universe.map(u => [u.symbol, u]));
    const btcMom = this.feed.getMomentum('BTCUSDT');
    const btcCrash = btcMom.range60sBps >= config.btc1mCrashBps;

    // 1. Collect slots whose symbol left universe, is blocked, or quoting paused
    const inactiveCancels: PendingCancelTask[] = [];
    for (const slot of this.slots.values()) {
      if (!slot.order || slot.inFlight || slot.awaitingCancelTerminal) continue;
      const entry = activeBySymbol.get(slot.symbol);
      const basisPaused = entry ? this.isBasisPaused(entry, config, universeScannedAt) : false;
      if (!canOpenNew || !entry || blockedSymbols.has(slot.symbol) || basisPaused || entry.fundingPaused) {
        inactiveCancels.push({ slot, urgent: true, reason: 'inactive_or_blocked' });
      }
    }
    if (inactiveCancels.length > 0) {
      await this.executeCancelTasks(inactiveCancels, mode, signal);
    }
    if (!canOpenNew || signal.aborted || this.cancelAllEpoch !== startCancelEpoch) {
      if (!canOpenNew) this.lastBudgetStates.clear();
      return;
    }

    // 2. Plan per-symbol desired actions (cancels, in-place modifies, new placements) in universe priority order
    const urgentCancels: PendingCancelTask[] = [];
    const urgentModifies: PendingModifyTask[] = [];
    const lazyCancels: PendingCancelTask[] = [];
    const lazyModifies: PendingModifyTask[] = [];
    const places: PendingPlaceTask[] = [];
    this.lastBudgetStates.clear();

    // Pre-scan eligible symbols & conservative unmanaged/live margin occupation (L091)
    const eligibleEntries: { entry: UniverseSymbolEntry; binTick: LiveBookTick; profile: WickConfig['tierA']; levelUsd: number; asterWidePauseNew: boolean }[] = [];
    const eligibleSet = new Set<string>();
    const asterWideCancelBps = Math.max(config.maxAsterSpreadBps * 1.5, 50);
    for (const entry of universe) {
      if (signal.aborted || this.cancelAllEpoch !== startCancelEpoch) return;
      if (blockedSymbols.has(entry.symbol) || this.isBasisPaused(entry, config, universeScannedAt) || entry.fundingPaused) continue;
      const binTick = this.feed.getFreshBook(entry.symbol, config.bookFreshnessMs, config.symbolBookFreshnessMs);
      if (!binTick) {
        const tuple = this.slotsBySymbol.get(entry.symbol);
        if (tuple) {
          for (const slot of tuple) {
            if (!slot) continue;
            if (slot.inFlight) { slot.pendingCancel = true; continue; }
            if (slot.order && !slot.awaitingCancelTerminal) {
              urgentCancels.push({ slot, urgent: true, reason: 'stale_book' });
            }
          }
        }
        continue;
      }
      const astBook = this.getAsterBook?.(entry.symbol, ASTER_WS_BOOK_FRESHNESS_MS) ?? null;
      const astSpreadBps = astBook ? diffBps(astBook.ask, astBook.bid) : null;
      if (astSpreadBps !== null && Number.isFinite(astSpreadBps) && astSpreadBps > asterWideCancelBps) {
        const tuple = this.slotsBySymbol.get(entry.symbol);
        if (tuple) {
          for (const slot of tuple) {
            if (!slot) continue;
            if (slot.inFlight) { slot.pendingCancel = true; continue; }
            if (slot.order && !slot.awaitingCancelTerminal) {
              urgentCancels.push({ slot, urgent: true, reason: 'aster_wide_spread' });
            }
          }
        }
        continue;
      }
      const asterWidePauseNew = astSpreadBps !== null && Number.isFinite(astSpreadBps) && astSpreadBps > config.maxAsterSpreadBps;
      const profile = entry.tier === 'A' ? config.tierA : entry.tier === 'B' ? config.tierB : config.tierC;
      const rawLevelUsd = Math.min(profile.notionalUsd, profile.maxSymbolSideUsd);
      const depthCapUsd = entry.asterDepth50BpsUsd > 0 ? entry.asterDepth50BpsUsd * 0.4 : rawLevelUsd;
      const levelUsd = Math.min(rawLevelUsd, depthCapUsd);
      if (levelUsd <= 0) {
        const tuple = this.slotsBySymbol.get(entry.symbol);
        if (tuple) {
          for (const slot of tuple) {
            if (!slot) continue;
            if (slot.inFlight) { slot.pendingCancel = true; continue; }
            if (slot.order && !slot.awaitingCancelTerminal) {
              urgentCancels.push({ slot, urgent: true, reason: 'tier_disabled' });
            }
          }
        }
        continue;
      }
      eligibleEntries.push({ entry, binTick, profile, levelUsd, asterWidePauseNew });
      eligibleSet.add(entry.symbol);
    }

    let unmanagedOccupiedMarginUsd = marginBudget?.extraOccupiedMarginUsd ?? 0;
    let totalLiveOccupiedMarginUsd = marginBudget?.extraOccupiedMarginUsd ?? 0;
    if (marginBudget) {
      for (const symbol of this.slotsBySymbol.keys()) {
        const occupied = this.symbolOccupiedMarginUsd(symbol, marginBudget.effectiveLeverageOf, marginBudget.quoteMarginFactor);
        totalLiveOccupiedMarginUsd += occupied;
        if (!eligibleSet.has(symbol)) unmanagedOccupiedMarginUsd += occupied;
      }
    }

    let usedEnterMarginUsd = unmanagedOccupiedMarginUsd;
    let usedRetainMarginUsd = unmanagedOccupiedMarginUsd;
    let pendingNewMarginDeltaUsd = 0;
    let enterExhausted = marginBudget ? !marginBudget.allowNewPlaces : false;
    let retainExhausted = false;
    let trimmedAny = false;
    const trimmedSlotsThisSweep: QuoteSlot[] = [];

    for (const { entry, binTick, profile, levelUsd, asterWidePauseNew } of eligibleEntries) {
      if (signal.aborted || this.cancelAllEpoch !== startCancelEpoch) return;
      const buySlot = this.ensureSlot(this.slotKey(entry.symbol, 'buy'), entry.symbol, 'buy');
      const sellSlot = this.ensureSlot(this.slotKey(entry.symbol, 'sell'), entry.symbol, 'sell');
      const slotMinQty = cmp(entry.rules.asterMinQty, entry.rules.binanceMinQty) >= 0
        ? entry.rules.asterMinQty
        : entry.rules.binanceMinQty;
      const slotMinNotional = cmp(entry.rules.asterMinNotional, entry.rules.binanceMinNotional) >= 0
        ? entry.rules.asterMinNotional
        : entry.rules.binanceMinNotional;
      for (const s of [buySlot, sellSlot]) {
        s.commonQtyStep = entry.rules.commonQtyStep;
        s.minQty = slotMinQty;
        s.minNotional = slotMinNotional;
      }
      const hasExisting = Boolean(
        buySlot.order || buySlot.inFlight || buySlot.awaitingCancelTerminal
        || sellSlot.order || sellSlot.inFlight || sellSlot.awaitingCancelTerminal,
      );

      let allowPlaceForSymbol = true;
      let existingMargin = 0;
      let symEffLev: number | null | undefined = null;
      if (asterWidePauseNew && !hasExisting) {
        this.lastBudgetStates.set(entry.symbol, 'quoting');
        continue;
      }

      if (marginBudget) {
        symEffLev = marginBudget.effectiveLeverageOf(entry.symbol);
        existingMargin = computeSymbolQuoteMarginUsd(
          this.slotOccupiedNotionalUsd(buySlot),
          this.slotOccupiedNotionalUsd(sellSlot),
          symEffLev,
          marginBudget.quoteMarginFactor,
        );
        const plannedMargin = asterWidePauseNew
          ? existingMargin
          : computeSymbolQuoteMarginUsd(levelUsd, levelUsd, symEffLev, marginBudget.quoteMarginFactor);
        const symReserveMargin = Math.max(plannedMargin, existingMargin);

        if (hasExisting) {
          if (!retainExhausted && usedRetainMarginUsd + existingMargin <= marginBudget.retainBudgetUsd + 1e-6) {
            const additionalMargin = Math.max(0, plannedMargin - existingMargin);
            const enterFits = !enterExhausted
              && usedEnterMarginUsd + symReserveMargin <= marginBudget.enterBudgetUsd + 1e-6
              && totalLiveOccupiedMarginUsd + pendingNewMarginDeltaUsd + additionalMargin <= marginBudget.enterBudgetUsd + 1e-6;
            if (enterFits) {
              usedRetainMarginUsd += symReserveMargin;
              usedEnterMarginUsd += symReserveMargin;
              allowPlaceForSymbol = true;
            } else {
              usedRetainMarginUsd += existingMargin;
              usedEnterMarginUsd += existingMargin;
              allowPlaceForSymbol = false;
              if (additionalMargin > 0) {
                enterExhausted = true;
              }
            }
            this.lastBudgetStates.set(entry.symbol, 'quoting');
          } else {
            retainExhausted = true;
            enterExhausted = true;
            for (const slot of [buySlot, sellSlot]) {
              if ((slot.order || slot.inFlight) && !slot.awaitingCancelTerminal) {
                if (slot.inFlight) slot.pendingCancel = true;
                else urgentCancels.push({ slot, urgent: true, reason: 'margin_budget_trim' });
                if (mode === 'live') {
                  this.pendingTrimSlotKeys.add(slot.key);
                  trimmedSlotsThisSweep.push(slot);
                }
                trimmedAny = true;
              }
            }
            this.lastBudgetStates.set(entry.symbol, 'budget_trimmed');
            continue;
          }
        } else {
          if (
            !enterExhausted
            && usedEnterMarginUsd + symReserveMargin <= marginBudget.enterBudgetUsd + 1e-6
            && totalLiveOccupiedMarginUsd + pendingNewMarginDeltaUsd + plannedMargin <= marginBudget.enterBudgetUsd + 1e-6
          ) {
            usedEnterMarginUsd += symReserveMargin;
            usedRetainMarginUsd += symReserveMargin;
            allowPlaceForSymbol = true;
            this.lastBudgetStates.set(entry.symbol, 'quoting');
          } else {
            enterExhausted = true;
            this.lastBudgetStates.set(entry.symbol, 'budget_skipped');
            continue;
          }
        }
      } else {
        this.lastBudgetStates.set(entry.symbol, 'quoting');
      }
      if (asterWidePauseNew) allowPlaceForSymbol = false;

      const anchor = this.anchorPriceFor(entry.symbol, binTick, entry.rules.asterTickSize);
      const cool = this.momentumCool.get(entry.symbol);
      const targetBps = btcCrash ? profile.bps + config.btcCrashExtraBps : profile.bps;
      let plannedBuyNotional = this.slotOccupiedNotionalUsd(buySlot);
      let plannedSellNotional = this.slotOccupiedNotionalUsd(sellSlot);

      for (const side of ['buy', 'sell'] as const) {
        const slot = side === 'buy' ? buySlot : sellSlot;
        const cooling = cool !== undefined && (side === 'buy' ? cool.buyUntil > at : cool.sellUntil > at);
        if (cooling) {
          if ((slot.order || slot.inFlight) && !slot.awaitingCancelTerminal) {
            if (slot.inFlight) slot.pendingCancel = true;
            else urgentCancels.push({ slot, urgent: true, reason: 'momentum_cooling' });
          }
          continue;
        }

        const signedBps = side === 'buy' ? -targetBps : targetBps;
        const rawPrice = priceAtOffsetBps(anchor, signedBps, entry.rules.asterTickSize, side === 'buy' ? 'floor' : 'ceil');
        const desiredPrice = clampToPercentFilter(
          rawPrice,
          binTick.mid,
          entry.rules.asterPercentUp,
          entry.rules.asterPercentDown,
          entry.rules.asterTickSize,
          side,
        );
        if (isZero(desiredPrice)) continue;

        // Ensure post-only safety margin vs both anchor and bare Binance book (P1-3)
        const anchorDistBps = this.orderDistanceBps(desiredPrice, anchor, side);
        const bareDistBps = this.orderDistanceBps(desiredPrice, binTick.mid, side);
        if (anchorDistBps < targetBps - config.shrinkTriggerBps || bareDistBps < MIN_BARE_BOOK_SAFE_BPS) {
          if ((slot.order || slot.inFlight) && !slot.awaitingCancelTerminal) {
            if (slot.inFlight) slot.pendingCancel = true;
            else urgentCancels.push({ slot, urgent: true, reason: 'safety_margin' });
          }
          continue;
        }

        const desiredQty = qtyFromNotional(levelUsd, desiredPrice, entry.rules.commonQtyStep);
        const invalidQtyOrNotional = isZero(desiredQty)
          || cmp(desiredQty, entry.rules.asterMinQty) < 0
          || cmp(desiredQty, entry.rules.binanceMinQty) < 0
          || cmp(desiredQty, entry.rules.asterMaxQty) > 0
          || cmp(desiredQty, entry.rules.binanceMaxQty) > 0
          || cmp(mul(desiredQty, desiredPrice), entry.rules.asterMinNotional) < 0
          || cmp(mul(desiredQty, desiredPrice), entry.rules.binanceMinNotional) < 0;
        if (invalidQtyOrNotional) {
          if ((slot.order || slot.inFlight) && !slot.awaitingCancelTerminal) {
            if (slot.inFlight) slot.pendingCancel = true;
            else urgentCancels.push({ slot, urgent: true, reason: 'below_min_notional' });
          }
          continue;
        }
        const notional = mul(desiredQty, desiredPrice);

        if (slot.inFlight || slot.awaitingCancelTerminal) {
          continue; // Phase A strict wait!
        }

        if (slot.order) {
          const curDistBps = this.orderDistanceBps(slot.order.price, anchor, side);
          const curBareDist = this.orderDistanceBps(slot.order.price, binTick.mid, side);
          const restBase = Math.max(slot.order.createdAt, slot.lastActionAt);
          const tooClose = curDistBps < targetBps - config.shrinkTriggerBps || curBareDist < MIN_BARE_BOOK_SAFE_BPS;
          const tooFar = curDistBps > targetBps + config.expandTriggerBps && (at - restBase >= config.minRestMs);
          if (tooClose) {
            const allowCloseModify = mode === 'live'
              && !btcCrash
              && curBareDist >= MIN_BARE_BOOK_SAFE_BPS
              && this.canModifyOrderPriceOnly(slot.order, desiredPrice, levelUsd, profile.maxSymbolSideUsd, entry.rules);
            if (allowCloseModify) {
              urgentModifies.push({
                slot, order: slot.order, price: desiredPrice, anchorPrice: anchor, targetBps,
                tickSize: entry.rules.asterTickSize,
                urgent: true, reason: 'too_close', bookFreshnessMs: config.bookFreshnessMs, symbolBookFreshnessMs: config.symbolBookFreshnessMs,
                shrinkTriggerBps: config.shrinkTriggerBps, btc1mCrashBps: config.btc1mCrashBps, plannedBtcCrash: btcCrash,
              });
            } else {
              urgentCancels.push({ slot, urgent: true, reason: 'too_close' });
            }
          } else if (tooFar && this.canSpendRefresh(config.maxRestRefreshPerMin, at)) {
            const allowFarModify = mode === 'live'
              && this.canModifyOrderPriceOnly(slot.order, desiredPrice, levelUsd, profile.maxSymbolSideUsd, entry.rules);
            if (allowFarModify) {
              lazyModifies.push({
                slot, order: slot.order, price: desiredPrice, anchorPrice: anchor, targetBps,
                tickSize: entry.rules.asterTickSize,
                urgent: false, reason: 'too_far', bookFreshnessMs: config.bookFreshnessMs, symbolBookFreshnessMs: config.symbolBookFreshnessMs,
                shrinkTriggerBps: config.shrinkTriggerBps, btc1mCrashBps: config.btc1mCrashBps, plannedBtcCrash: btcCrash,
              });
            } else {
              lazyCancels.push({ slot, urgent: false, reason: 'too_far' });
            }
          }
          continue;
        }

        // Phase B: slot is completely empty and confirmed free -> queue new GTX order
        if (!allowPlaceForSymbol) continue;
        if (signal.aborted || this.cancelAllEpoch !== startCancelEpoch) return;
        if (mode === 'shadow' && this.rejectShadowCrossedGtx(slot, desiredPrice, at)) continue;
        if (!this.canSpendRefresh(config.maxRestRefreshPerMin, at)) {
          if (mode === 'shadow') {
            this.emitRecord({
              at,
              symbol: entry.symbol,
              kind: 'quote_budget_skip',
              side,
              tier: 1,
              price: desiredPrice,
              qty: desiredQty,
              anchorPrice: anchor,
              targetBps,
              basisBps: this.emaBasis.get(entry.symbol) ?? null,
              btc60sBps: btcMom.range60sBps,
              detail: { limitPerMin: config.maxRestRefreshPerMin },
            });
          }
          continue;
        }
        const notionalNum = Number(notional);
        if (side === 'buy') plannedBuyNotional = Math.max(plannedBuyNotional, notionalNum);
        else plannedSellNotional = Math.max(plannedSellNotional, notionalNum);
        places.push({
          slot,
          price: desiredPrice,
          qty: desiredQty,
          anchorPrice: anchor,
          targetBps,
          tickSize: entry.rules.asterTickSize,
          bookFreshnessMs: config.bookFreshnessMs,
          symbolBookFreshnessMs: config.symbolBookFreshnessMs,
          shrinkTriggerBps: config.shrinkTriggerBps,
          btc1mCrashBps: config.btc1mCrashBps,
          plannedBtcCrash: btcCrash,
        });
      }

      if (marginBudget) {
        const postPlanMargin = computeSymbolQuoteMarginUsd(plannedBuyNotional, plannedSellNotional, symEffLev, marginBudget.quoteMarginFactor);
        pendingNewMarginDeltaUsd += Math.max(0, postPlanMargin - existingMargin);
      }
    }

    // 3. Execute urgent risk reductions first (bounded concurrency + symbol allOpenOrders / batch modify)
    if (trimmedAny && mode === 'live') this.trimBatchInProgress = true;
    try {
      if (urgentCancels.length > 0) {
        await this.executeCancelTasks(urgentCancels, mode, signal);
      }
    } finally {
      this.trimBatchInProgress = false;
    }
    if (trimmedAny) {
      for (const slot of trimmedSlotsThisSweep) {
        if (!slot.order && !slot.inFlight && !slot.awaitingCancelTerminal && !slot.pendingCancel) {
          this.pendingTrimSlotKeys.delete(slot.key);
        }
      }
      if (this.pendingTrimSlotKeys.size === 0) {
        try { marginBudget?.onBudgetTrim?.(); } catch { /* ignore */ }
        if (mode === 'live') {
          try { this.onBudgetTrimSettled?.(); } catch { /* ignore */ }
        }
      }
    }
    if (urgentModifies.length > 0 && !signal.aborted && this.cancelAllEpoch === startCancelEpoch) {
      await this.executeModifyTasks(urgentModifies, signal);
    }
    if (signal.aborted || this.cancelAllEpoch !== startCancelEpoch) return;

    // 4. Execute lazy cancels, lazy modifies, and new placements with bounded concurrency & 5-order batching
    if (lazyCancels.length > 0) {
      if (mode === 'shadow' && lazyCancels.length >= 2) {
        await this.cancelShadowBatchTasks(lazyCancels, mode, signal, startCancelEpoch);
      } else {
        await runBounded(lazyCancels, QUOTER_CONCURRENCY, async task => {
          if (signal.aborted || this.cancelAllEpoch !== startCancelEpoch) return;
          await this.cancelSlot(task.slot.key, mode, signal, false, task.reason);
        });
      }
    }
    if (lazyModifies.length > 0 && !signal.aborted && this.cancelAllEpoch === startCancelEpoch) {
      await this.executeModifyTasks(lazyModifies, signal);
    }
    if (places.length > 0 && !signal.aborted && this.cancelAllEpoch === startCancelEpoch) {
      await this.executePlaceTasks(places, mode, signal, startCancelEpoch);
    }
  }

  /** Reconcile slots stuck in `awaitingCancelTerminal` (canceling / unknown) against live openOrders (P1-3). */
  async reconcileStuckSlots(venueOpenMap: ReadonlyMap<string, OpenOrderSummary>, signal: AbortSignal): Promise<void> {
    for (const slot of this.slots.values()) {
      if (signal.aborted) return;
      const ord = slot.order;
      if (!ord || slot.inFlight || !slot.awaitingCancelTerminal || ord.mode !== 'live') continue;
      const open = venueOpenMap.get(ord.clientOrderId);
      if (open) {
        if (!this.matchesCatch(open, ord, 'live')) continue;
        slot.order = this.observeOpenOrder(open, ord);
        await this.cancelSlot(slot.key, 'live', signal, true);
        continue;
      }
      try {
        const queried = await this.aster.queryOrder(this.asterAccountId, ord.symbol, ord.clientOrderId, { signal });
        if (queried) {
          if (!this.matchesCatch(queried, ord, 'live')) continue;
          this.handleOrderUpdate(queried, 'live');
        }
        if (queried && slot.order?.clientOrderId === ord.clientOrderId) {
          await this.cancelSlot(slot.key, 'live', signal, true);
        } else if (!queried) {
          this.unconfirmedCancel(slot, ord);
        }
      } catch {
        this.unconfirmedCancel(slot, ord);
      }
    }
  }

  private unconfirmedCancel(slot: QuoteSlot, order: WickOrderRecord): false {
    if (slot.order?.clientOrderId === order.clientOrderId && ++slot.cancelChecks === MAX_CANCEL_CHECKS) {
      this.onHaltRequired?.(`Aster 撤单 ${order.clientOrderId} 未取得终态，请核对原单`);
    }
    return false;
  }

  private matchesCatch(report: OpenOrderSummary | LimitOrderReport, local: WickOrderRecord | null, mode: WickMode): boolean {
    try { assertWickReport(report, local, 'catch', mode); return true; }
    catch { this.onHaltRequired?.(`Aster 接针原单 ${local?.clientOrderId ?? report.clientOrderId} 回报身份不符，请核对`); return false; }
  }

  observeOpenOrder(open: OpenOrderSummary, original: WickOrderRecord): WickOrderRecord {
    const current = this.store.getOrder(original.clientOrderId) ?? original;
    const merged = recordWickOpenSnapshot(this.store, open, current, this.now());
    this.restoreCatchSlot(current, merged);
    return merged;
  }

  private restoreCatchSlot(prior: WickOrderRecord | null, merged: WickOrderRecord): void {
    if (!prior || prior.role !== 'catch' || !isTerminalOrderStatus(prior.status) || isTerminalOrderStatus(merged.status)) return;
    if (prior.tier !== 1) {
      this.onHaltRequired?.(`检测到历史多档遗留委托 ${prior.clientOrderId}（T${prior.tier}）重新变为活动态，请核对撤清`);
      return;
    }
    const key = this.slotKey(prior.symbol, prior.side), slot = this.ensureSlot(key, prior.symbol, prior.side);
    if (slot.order && slot.order.clientOrderId !== prior.clientOrderId) {
      this.onHaltRequired?.(`接针档位已有另一笔委托，须核对原单 ${prior.clientOrderId}`);
      return;
    }
    this.orderToSlot.set(prior.clientOrderId, key);
    slot.order = merged;
    slot.awaitingCancelTerminal = true;
  }

  /** Persist the exchange evidence and reserve or release its original quote slot. */
  observeCatchReport(
    report: LimitOrderReport,
    mode: WickMode,
    receivedAt: number,
    modifyMeta?: { authoritativePrice?: boolean; anchorPrice?: string; targetBps?: number },
  ): boolean {
    const slotKey = this.orderToSlot.get(report.clientOrderId);
    const existing = this.store.getOrder(report.clientOrderId);
    if (!this.matchesCatch(report, existing, mode)) return false;
    // An authenticated orphan WS frame can arrive before REST discovery. Pin its full identity
    // even when it has no fill yet, so a later conflicting frame cannot become its first receipt.
    const original: WickOrderRecord = existing ?? {
      clientOrderId: report.clientOrderId, exchangeOrderId: report.orderId, symbol: report.symbol, mode,
      role: 'catch', tier: 1, side: report.side, price: report.price ?? '0', qty: report.quantity, filledQty: '0',
      accountedQty: '0', avgPrice: null, anchorPrice: report.price ?? '0', targetBps: 0, status: 'new', orderType: 'GTX',
      positionId: null, createdAt: receivedAt, updatedAt: receivedAt, closedAt: null,
    };
    const terminal = isTerminalOrderStatus(report.status);
    const merged = mergeOrderMonotonic(
      existing,
      {
        ...original,
        exchangeOrderId: report.orderId,
        price: report.price ?? original.price,
        anchorPrice: modifyMeta?.anchorPrice ?? original.anchorPrice,
        targetBps: modifyMeta?.targetBps ?? original.targetBps,
        priceAt: report.updateTime,
        filledQty: report.filledQuantity,
        avgPrice: report.averagePrice,
        reportAt: report.updateTime, statusAt: report.updateTime,
        status: report.status,
        updatedAt: receivedAt,
        closedAt: terminal ? receivedAt : null,
      },
      modifyMeta?.authoritativePrice ? { authoritativePrice: true } : undefined,
    );
    this.store.upsertOrder(merged);
    this.restoreCatchSlot(existing, merged);
    if (slotKey) {
      const slot = this.slots.get(slotKey);
      if (slot && slot.order?.clientOrderId === report.clientOrderId) {
        if (isTerminalOrderStatus(merged.status)) {
          // L203: always record full elapsed cancel latency from the first cancel initiation as soon as terminal status arrives
          // (whether via WS during inFlight HTTP or delayed reconcile), and clear cancelStartedAt to prevent double-counting.
          if (slot.cancelOrderId === report.clientOrderId && slot.cancelStartedAt !== null) {
            if (merged.status === 'canceled' || merged.status === 'expired') {
              this.store.insertTelemetry({
                at: receivedAt, mode, kind: 'cancel', symbol: report.symbol,
                wsDelayMs: null, prepMs: null, roundTripMs: Math.max(0, receivedAt - slot.cancelStartedAt),
                expectedSlipBps: null, actualSlipBps: null,
                note: slot.cancelUrgent ? '紧急撤单' : '惰性改挂撤单',
              });
            }
            slot.cancelStartedAt = null;
            slot.cancelOrderId = null;
            slot.cancelUrgent = false;
          }
          slot.order = null;
          slot.awaitingCancelTerminal = false;
          slot.cancelChecks = 0;
          // NOTE: Never reset slot.inFlight here — only placeSlot/modifySlot/cancelSlot's own finally block owns inFlight (P0-5)
          this.orderToSlot.delete(report.clientOrderId);
          if (mode === 'live') this.markLiveQuoteMutation();
          for (const notify of this.terminalWaiters) notify();
          if (mode === 'live') this.settleTrimSlot(slotKey);
          if (merged.status !== 'filled') {
            try { this.onSlotReleased?.(report.symbol); } catch { /* ignore */ }
          }
        } else {
          if (mode === 'live') this.markLiveQuoteMutation();
          slot.order = merged;
        }
      }
    }

    return true;
  }

  handleOrderUpdate(
    report: LimitOrderReport,
    mode: WickMode,
    receivedAt = this.now(),
    modifyMeta?: { authoritativePrice?: boolean; anchorPrice?: string; targetBps?: number },
  ): void {
    if (this.observeCatchReport(report, mode, receivedAt, modifyMeta) && !isZero(report.filledQuantity)) {
      this.onFill({
        clientOrderId: report.clientOrderId,
        exchangeOrderId: report.orderId || null,
        symbol: report.symbol,
        side: report.side,
        filledQty: report.filledQuantity, quantity: report.quantity,
        avgPrice: report.averagePrice,
        reportAt: report.updateTime,
        status: report.status,
        tradeTime: report.tradeTime ?? report.updateTime ?? receivedAt,
        receivedAt,
        mode,
      });
    }
  }

  /** Round-robin basis refresh & shadow virtual book fallback (prioritizes basis-paused symbols; skips REST depth when Aster WS cache is fresh). */
  async pollShadowAndBasis(
    universe: readonly UniverseSymbolEntry[],
    mode: WickMode,
    signal: AbortSignal,
    config?: WickConfig,
    universeScannedAt = 0,
  ): Promise<void> {
    if (universe.length === 0) return;
    const count = Math.min(BASIS_POLL_BATCH_SIZE, universe.length);
    const batch: UniverseSymbolEntry[] = [];
    const seen = new Set<string>();
    const paused = universe.filter(u => (config ? this.isBasisPaused(u, config, universeScannedAt) : u.basisPaused));
    const pausedQuota = paused.length > 0 ? Math.min(paused.length, Math.max(1, count - 2)) : 0;
    for (let i = 0; i < pausedQuota; i++) {
      const entry = paused[(this.pausedBasisCursor++) % paused.length]!;
      if (!seen.has(entry.symbol)) {
        seen.add(entry.symbol);
        batch.push(entry);
      }
    }
    for (let tried = 0; batch.length < count && tried < universe.length; tried++) {
      const entry = universe[(this.basisCursor++) % universe.length]!;
      if (seen.has(entry.symbol)) continue;
      seen.add(entry.symbol);
      batch.push(entry);
    }
    for (const entry of batch) {
      if (signal.aborted) return;
      const binTick = config
        ? this.feed.getFreshBook(entry.symbol, config.bookFreshnessMs, config.symbolBookFreshnessMs)
        : this.feed.getBook(entry.symbol);
      if (!binTick) continue;

      const astWsBook = this.getAsterBook?.(entry.symbol, ASTER_WS_BOOK_FRESHNESS_MS);
      if (astWsBook) {
        const at = this.now();
        const lastSample = this.lastEmaSampleAt.get(entry.symbol);
        if (lastSample === undefined || at < lastSample || at - lastSample >= EMA_SAMPLE_MIN_INTERVAL_MS) {
          this.observeAsterMid(entry.symbol, astWsBook.mid, binTick.mid);
        }
        continue;
      }

      try {
        const depth = await this.aster.depth(entry.symbol, 5, { signal });
        if (!depth.bids.length || !depth.asks.length) continue;
        const bestBid = depth.bids[0]![0];
        const bestAsk = depth.asks[0]![0];
        // Use exact decimal midDecimal so sub-1e-6 meme tokens never trigger scientific notation DecimalError (P1-3)
        const astMid = midDecimal(bestBid, bestAsk);
        this.observeAsterMid(entry.symbol, astMid, binTick.mid);

        if (mode !== 'shadow') continue;
        const at = this.now();
        for (const side of ['buy', 'sell'] as const) {
          const slot = this.slots.get(this.slotKey(entry.symbol, side));
          if (!slot?.order || slot.order.mode !== 'shadow') continue;
          const hit = side === 'buy'
            ? cmp(bestAsk, slot.order.price) <= 0
            : cmp(bestBid, slot.order.price) >= 0;
          if (!hit) continue;
          const levels = side === 'buy' ? depth.asks : depth.bids;
          let availableQty = '0';
          for (const [lvlPx, lvlQty] of levels) {
            const crossed = side === 'buy'
              ? cmp(lvlPx, slot.order.price) <= 0
              : cmp(lvlPx, slot.order.price) >= 0;
            if (!crossed) break;
            if (cmp(lvlQty, '0') > 0) availableQty = add(availableQty, lvlQty);
          }
          if (isZero(availableQty)) continue;
          this.tryFillShadowSlot(slot, slot.order.price, at, at, availableQty, {
            source: 'restDepth',
            asterBid: bestBid,
            asterAsk: bestAsk,
          });
        }
      } catch {
        // Ignore transient depth probe failure
      }
    }
  }

  /** Cancel all catch orders on one symbol (e.g. after a fill or book staleness). */
  async cancelSymbol(symbol: string, mode: WickMode, signal: AbortSignal, onlySide?: 'buy' | 'sell'): Promise<void> {
    const ready: PendingCancelTask[] = [];
    const deferred: Promise<boolean>[] = [];
    for (const slot of this.slots.values()) {
      if (slot.symbol !== symbol) continue;
      if (onlySide && slot.side !== onlySide) continue;
      if (!slot.order && !slot.inFlight) continue;
      if (slot.inFlight) deferred.push(this.cancelSlot(slot.key, mode, signal, true));
      else if (slot.order) ready.push({ slot, urgent: true, reason: onlySide ? 'side_cancel' : 'symbol_cancel' });
    }
    if (!onlySide && ready.length > 0) {
      await this.executeCancelTasks(ready, mode, signal);
    } else if (ready.length > 0) {
      await runBounded(ready, QUOTER_CONCURRENCY, async task => {
        await this.cancelSlot(task.slot.key, mode, signal, true, task.reason);
      });
    }
    if (deferred.length > 0) await Promise.allSettled(deferred);
  }

  /** Cancel every active catch order (including in-flight placements) across all symbols (Round-2 P0-1). */
  async cancelAll(mode: WickMode, signal: AbortSignal, options?: { repeatCooldownMs?: number }): Promise<{ attempted: number; failed: number }> {
    this.cancelAllEpoch++;
    this.lastBudgetStates.clear();
    this.pendingTrimSlotKeys.clear();
    for (const s of this.slots.values()) {
      if (s.inFlight || s.order !== null) s.pendingCancel = true;
    }
    // Wait for all in-flight placeSlot/modifySlot/cancelSlot ops (bounded loop handles dual concurrent cancelAll cleanly)
    for (let pass = 0; pass < 3 && this.inFlightOps.size > 0; pass++) {
      await Promise.allSettled([...this.inFlightOps]);
    }
    const nowAt = this.now();
    const cooldownMs = options?.repeatCooldownMs ?? 0;
    const allActive = [...this.slots.values()].filter(s => s.order !== null);
    const activeSlots = cooldownMs > 0
      ? allActive.filter(s => !s.awaitingCancelTerminal || nowAt - s.lastCancelAttemptAt >= cooldownMs)
      : allActive;
    let usedAllOpen: QuoteSlot[] = [];
    if (activeSlots.length > 0) {
      usedAllOpen = await this.executeCancelTasks(
        activeSlots.map(slot => ({ slot, urgent: true, reason: 'cancel_all' })),
        mode,
        signal,
      );
    }
    if (this.inFlightOps.size > 0) {
      await Promise.allSettled([...this.inFlightOps]);
    }
    // When `allOpenOrders` was used on lifecycle cancelAll (stop/pause/drain), wait briefly for WS terminal receipts
    // and settle any still-unconfirmed slots via bounded queryOrder so SQLite closes cleanly before stop()/drain() returns.
    if (usedAllOpen.length > 0 && !signal.aborted) {
      await this.settleAllOpenCanceledSlots(usedAllOpen, signal);
    }
    const failed = [...this.slots.values()].filter(s => s.order !== null).length;
    return { attempted: activeSlots.length, failed };
  }

  private async settleAllOpenCanceledSlots(slots: readonly QuoteSlot[], signal: AbortSignal): Promise<void> {
    const remaining = () => slots.filter(s => s.order !== null && s.order.mode === 'live' && !s.inFlight);
    if (remaining().length === 0) return;
    // Brief grace wait for in-flight WS CANCELED frames (exits immediately when all slots settle).
    await new Promise<void>(resolve => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', finish);
        this.terminalWaiters.delete(check);
        resolve();
      };
      const check = () => { if (remaining().length === 0) finish(); };
      this.terminalWaiters.add(check);
      signal.addEventListener('abort', finish, { once: true });
      const timer = setTimeout(finish, ALL_OPEN_SETTLE_WAIT_MS);
      timer.unref?.();
      check();
    });
    const stillOpen = remaining();
    if (stillOpen.length === 0 || signal.aborted) return;
    await runBounded(stillOpen, QUOTER_CONCURRENCY, async slot => {
      const ord = slot.order;
      if (!ord || slot.inFlight || signal.aborted) return;
      const queried = await this.aster.queryOrder(this.asterAccountId, ord.symbol, ord.clientOrderId, { signal }).catch(() => null);
      if (queried && this.matchesCatch(queried, this.store.getOrder(ord.clientOrderId) ?? ord, 'live')) {
        this.handleOrderUpdate(queried, 'live', this.now());
      }
      if (slot.order?.clientOrderId === ord.clientOrderId) {
        slot.lastCancelAttemptAt = this.now();
      }
    });
  }

  /**
   * Symbols with any slot activity: an order, a place, modify or cancel still being sent, or a cancel awaiting its end.
   * Unlike listSlotSummaries it includes slots whose order is not known yet. `pendingCancel` is left out on purpose: it is
   * only ever set together with `inFlight` or `order`, and cancelAll leaves it set after the cancel ends, so counting it
   * would hold the L205 claim forever after a pause, stop or outage (22.2 item 4).
   */
  activeSlotSymbols(): Set<string> {
    const set = new Set<string>();
    for (const slot of this.slots.values()) {
      if (slot.order || slot.inFlight || slot.awaitingCancelTerminal) set.add(slot.symbol);
    }
    return set;
  }

  activeOrderCount(): number {
    let n = 0;
    for (const s of this.slots.values()) if (s.order) n++;
    return n;
  }

  activeOrderNotionalUsd(): number {
    let total = 0;
    for (const s of this.slots.values()) {
      if (!s.order) continue;
      const v = Number(s.order.price) * Number(s.order.qty);
      if (Number.isFinite(v)) total += v;
    }
    return total;
  }

  listSlotSummaries(): QuoteSlotSummary[] {
    const out: QuoteSlotSummary[] = [];
    for (const slot of this.slots.values()) {
      if (!slot.order) continue;
      const tick = this.feed.getBook(slot.symbol);
      const liveDist = tick ? Number(this.orderDistanceBps(slot.order.price, tick.mid, slot.side).toFixed(1)) : null;
      out.push({
        symbol: slot.symbol,
        side: slot.side,
        tier: slot.tier,
        clientOrderId: slot.order.clientOrderId,
        price: slot.order.price,
        qty: slot.order.qty,
        targetBps: slot.order.targetBps,
        liveDistanceBps: liveDist,
        status: slot.awaitingCancelTerminal ? 'canceling' : slot.order.status,
      });
    }
    return out.sort((a, b) => a.symbol.localeCompare(b.symbol) || a.side.localeCompare(b.side) || a.tier - b.tier);
  }

  private slotKey(symbol: string, side: 'buy' | 'sell'): string {
    return `${symbol}:${side}`;
  }

  private ensureSlot(key: string, symbol: string, side: 'buy' | 'sell'): QuoteSlot {
    let slot = this.slots.get(key);
    if (!slot) {
      slot = {
        key, symbol, side, tier: 1, order: null, inFlight: false, inFlightNotionalUsd: 0, awaitingCancelTerminal: false, pendingCancel: false,
        opToken: 0, cancelChecks: 0, cancelStartedAt: null, cancelOrderId: null, cancelUrgent: false, lastCancelAttemptAt: 0, lastActionAt: 0,
        commonQtyStep: null, minQty: null, minNotional: null,
      };
      this.slots.set(key, slot);
      let tuple = this.slotsBySymbol.get(symbol);
      if (!tuple) {
        tuple = [undefined, undefined];
        this.slotsBySymbol.set(symbol, tuple);
      }
      tuple[side === 'buy' ? 0 : 1] = slot;
    }
    return slot;
  }

  private assertSafeQuotePriceBeforeSend(
    slot: QuoteSlot,
    price: string,
    targetBps: number,
    tickSize: string,
    bookFreshnessMs: number,
    symbolBookFreshnessMs: number,
    shrinkTriggerBps: number,
    btc1mCrashBps: number,
    plannedBtcCrash: boolean,
  ): void {
    const freshTick = this.feed.getFreshBook(slot.symbol, bookFreshnessMs, symbolBookFreshnessMs);
    if (!freshTick) throw new AsterOrderError('not-sent', `发送前 ${slot.symbol} Binance 盘口已过期`, null);
    const nowAt = this.now();
    if (slot.tier === 1) {
      const cool = this.momentumCool.get(slot.symbol);
      const sideCoolUntil = slot.side === 'buy' ? (cool?.buyUntil ?? 0) : (cool?.sellUntil ?? 0);
      if (sideCoolUntil > nowAt) throw new AsterOrderError('not-sent', `发送前 ${slot.symbol} 触发同侧动量冷却`, null);
      if (!plannedBtcCrash && this.feed.getMomentum('BTCUSDT').range60sBps >= btc1mCrashBps) {
        throw new AsterOrderError('not-sent', `发送前 ${slot.symbol} 触发 BTC 急跌保护`, null);
      }
    }
    const anchor = this.anchorPriceFor(slot.symbol, freshTick, tickSize);
    const anchorDistBps = this.orderDistanceBps(price, anchor, slot.side);
    const bareDistBps = this.orderDistanceBps(price, freshTick.mid, slot.side);
    if (anchorDistBps < targetBps - shrinkTriggerBps || bareDistBps < MIN_BARE_BOOK_SAFE_BPS) {
      throw new AsterOrderError('not-sent', `发送前 ${slot.symbol} 委托价已偏离安全距离`, null);
    }
  }

  private canModifyOrderPriceOnly(
    order: WickOrderRecord,
    desiredPrice: string,
    levelUsd: number,
    maxSymbolSideUsd: number,
    rules: UniverseSymbolEntry['rules'],
  ): boolean {
    if (!this.aster.modifyLimit) return false;
    if (order.mode !== 'live' || order.status !== 'new' || !isZero(order.filledQty)) return false;
    if (cmp(desiredPrice, order.price) === 0) return false;
    const newNotionalStr = mul(order.qty, desiredPrice);
    if (cmp(newNotionalStr, rules.asterMinNotional) < 0 || cmp(newNotionalStr, rules.binanceMinNotional) < 0) return false;
    const newNotional = Number(newNotionalStr);
    if (!Number.isFinite(newNotional) || newNotional <= 0 || levelUsd <= 0) return false;
    if (Math.abs(newNotional - levelUsd) / levelUsd > MODIFY_MAX_NOTIONAL_DRIFT_RATIO) return false;
    if (newNotional > maxSymbolSideUsd + 1e-6) return false;
    return true;
  }

  private async executeCancelTasks(tasks: readonly PendingCancelTask[], mode: WickMode, signal: AbortSignal): Promise<QuoteSlot[]> {
    if (mode === 'shadow' && tasks.length >= 2) {
      await this.cancelShadowBatchTasks(tasks, mode, signal);
      return [];
    }
    const bySymbol = new Map<string, PendingCancelTask[]>();
    for (const task of tasks) {
      const list = bySymbol.get(task.slot.symbol) ?? [];
      list.push(task);
      bySymbol.set(task.slot.symbol, list);
    }
    const singleTasks: PendingCancelTask[] = [];
    const symbolAllTasks: { symbol: string; items: PendingCancelTask[] }[] = [];
    const nowAt = this.now();

    for (const [symbol, list] of bySymbol.entries()) {
      const symSlots = this.slotsBySymbol.get(symbol);
      const activeLiveSlotsForSymbol = symSlots
        ? symSlots.filter((s): s is QuoteSlot => Boolean(s && (s.order?.mode === 'live' || s.inFlight)))
        : [];
      const requestedKeys = new Set(list.map(t => t.slot.key));
      const recentlyAllCanceled = nowAt - (this.lastAllOpenCancelAt.get(symbol) ?? 0) < ALL_OPEN_CANCEL_COOLDOWN_MS;
      const coversAllLive = activeLiveSlotsForSymbol.length >= 2
        && activeLiveSlotsForSymbol.every(s => !s.inFlight && s.order?.mode === 'live' && requestedKeys.has(s.key));
      if (mode === 'live' && coversAllLive && !recentlyAllCanceled && this.aster.cancelAllOpenOrders && this.canCancelAllOnSymbol(symbol)) {
        symbolAllTasks.push({ symbol, items: list });
      } else {
        singleTasks.push(...list);
      }
    }

    const usedAllOpenSlots: QuoteSlot[] = [];
    await Promise.allSettled([
      runBounded(symbolAllTasks, QUOTER_CONCURRENCY, async ({ symbol, items }) => {
        const slots = items.map(t => t.slot);
        const sent = await this.cancelSymbolAllOrders(symbol, slots, signal);
        if (sent) {
          usedAllOpenSlots.push(...slots);
        } else {
          await runBounded(items, QUOTER_CONCURRENCY, async task => {
            await this.cancelSlot(task.slot.key, mode, signal, task.urgent, task.reason);
          });
        }
      }),
      runBounded(singleTasks, QUOTER_CONCURRENCY, async task => {
        await this.cancelSlot(task.slot.key, mode, signal, task.urgent, task.reason);
      }),
    ]);
    return usedAllOpenSlots;
  }

  private cancelSymbolAllOrders(symbol: string, slots: readonly QuoteSlot[], signal: AbortSignal): Promise<boolean> {
    const ready = slots.filter(s => s.order && s.order.mode === 'live' && !s.inFlight);
    if (ready.length < 2 || !this.aster.cancelAllOpenOrders) return Promise.resolve(false);
    const startedAt = this.now();
    const pairs = ready.map(slot => {
      const order = slot.order!;
      slot.inFlight = true;
      slot.awaitingCancelTerminal = true;
      slot.lastCancelAttemptAt = startedAt;
      if (slot.cancelOrderId !== order.clientOrderId || slot.cancelStartedAt === null) {
        slot.cancelOrderId = order.clientOrderId;
        slot.cancelStartedAt = startedAt;
        slot.cancelUrgent = true;
      }
      return { slot, order };
    });
    return this.trackOp((async (): Promise<boolean> => {
      try {
        await this.aster.cancelAllOpenOrders!(this.asterAccountId, symbol, {
          signal,
          beforeSend: () => {
            if (!this.canCancelAllOnSymbol(symbol)) throw new Error(`标的 ${symbol} 存在在途实盘持仓或平仓单，拒绝整币全撤`);
            this.store.tx(() => {
              const at = this.now();
              for (const { order } of pairs) {
                const cur = this.store.getOrder(order.clientOrderId) ?? order;
                if (cur.statusAt == null && !isTerminalOrderStatus(cur.status) && cur.status !== 'unknown') {
                  this.store.upsertOrder({ ...cur, status: 'canceling', statusAt: null, updatedAt: at });
                }
              }
            });
          },
        });
        this.lastAllOpenCancelAt.set(symbol, this.now());
        return true;
      } catch {
        return false;
      } finally {
        for (const { slot } of pairs) slot.inFlight = false;
      }
    })(), true);
  }

  private async cancelShadowBatchTasks(
    tasks: readonly PendingCancelTask[],
    mode: WickMode,
    signal: AbortSignal,
    startCancelEpoch?: number,
  ): Promise<void> {
    const shadowBatch: PendingCancelTask[] = [];
    const fallbackLive: PendingCancelTask[] = [];
    for (const task of tasks) {
      if (startCancelEpoch !== undefined && (signal.aborted || this.cancelAllEpoch !== startCancelEpoch)) break;
      const slot = task.slot;
      if (slot.inFlight) {
        slot.pendingCancel = true;
        continue;
      }
      if (!slot.order) continue;
      if (slot.order.mode === 'shadow') shadowBatch.push(task);
      else fallbackLive.push(task);
    }
    if (shadowBatch.length >= 2) {
      const startedAt = this.now();
      const afterCommit: (() => void)[] = [];
      const seenSlots = new Set<QuoteSlot>();
      this.store.tx(() => {
        for (const task of shadowBatch) {
          if (startCancelEpoch !== undefined && (signal.aborted || this.cancelAllEpoch !== startCancelEpoch)) break;
          const slot = task.slot;
          if (seenSlots.has(slot) || slot.inFlight || !slot.order || slot.order.mode !== 'shadow') continue;
          seenSlots.add(slot);
          const order = slot.order;
          const dbOrder = this.store.getOrder(order.clientOrderId);
          const cancelStatusAt = Math.max(startedAt, dbOrder?.statusAt ?? 0);
          const closed = mergeOrderMonotonic(dbOrder, {
            ...(dbOrder ?? order), status: 'canceled', statusAt: cancelStatusAt, updatedAt: startedAt, closedAt: startedAt,
          });
          this.store.upsertOrder(closed);
          afterCommit.push(() => {
            slot.lastCancelAttemptAt = startedAt;
            slot.order = null;
            slot.pendingCancel = false;
            slot.awaitingCancelTerminal = false;
            slot.cancelStartedAt = null;
            slot.cancelOrderId = null;
            slot.cancelUrgent = false;
            this.orderToSlot.delete(order.clientOrderId);
            this.emitRecord({
              at: startedAt,
              symbol: order.symbol,
              kind: 'quote_cancel',
              side: order.side,
              tier: order.tier,
              refId: order.clientOrderId,
              price: order.price,
              qty: order.qty,
              anchorPrice: order.anchorPrice,
              targetBps: order.targetBps,
              basisBps: this.emaBasis.get(order.symbol) ?? null,
              detail: {
                urgent: task.urgent,
                reason: task.reason ?? (task.urgent ? 'urgent' : 'reprice'),
                orderAgeMs: Math.max(0, startedAt - order.createdAt),
              },
            });
          });
        }
      });
      for (const apply of afterCommit) apply();
    } else if (shadowBatch.length === 1) {
      const task = shadowBatch[0]!;
      await this.cancelSlot(task.slot.key, mode, signal, task.urgent, task.reason);
    }
    if (fallbackLive.length > 0) {
      await runBounded(fallbackLive, QUOTER_CONCURRENCY, async task => {
        if (startCancelEpoch !== undefined && (signal.aborted || this.cancelAllEpoch !== startCancelEpoch)) return;
        await this.cancelSlot(task.slot.key, mode, signal, task.urgent, task.reason);
      });
    }
  }

  private placeShadowBatchSync(tasks: readonly PendingPlaceTask[], signal: AbortSignal, startCancelEpoch: number): void {
    const at = this.now();
    const btc60sBps = this.feed.getMomentum('BTCUSDT').range60sBps;
    const afterCommit: (() => void)[] = [];
    const seenSlots = new Set<QuoteSlot>();
    this.store.tx(() => {
      for (const task of tasks) {
        if (signal.aborted || this.cancelAllEpoch !== startCancelEpoch) break;
        const { slot, price, qty, anchorPrice, targetBps } = task;
        if (seenSlots.has(slot) || slot.inFlight || slot.order || slot.awaitingCancelTerminal) continue;
        seenSlots.add(slot);
        if (this.rejectShadowCrossedGtx(slot, price, at)) {
          afterCommit.push(() => {
            slot.pendingCancel = false;
            slot.cancelChecks = 0;
          });
          continue;
        }
        const clientOrderId = makeOrderId('c', slot.tier);
        const record: WickOrderRecord = {
          clientOrderId,
          exchangeOrderId: null,
          mode: 'shadow',
          symbol: slot.symbol,
          role: 'catch',
          orderType: 'GTX',
          tier: slot.tier,
          side: slot.side,
          price,
          qty,
          filledQty: '0',
          accountedQty: '0',
          avgPrice: null,
          anchorPrice,
          targetBps,
          status: 'new',
          positionId: null,
          createdAt: at,
          updatedAt: at,
          closedAt: null,
        };
        this.store.upsertOrder(record);
        afterCommit.push(() => {
          slot.pendingCancel = false;
          slot.cancelChecks = 0;
          ++slot.opToken;
          slot.order = record;
          this.orderToSlot.set(clientOrderId, slot.key);
          slot.lastActionAt = at;
          this.emitRecord({
            at,
            symbol: slot.symbol,
            kind: 'quote_place',
            side: slot.side,
            tier: slot.tier,
            refId: clientOrderId,
            price,
            qty,
            anchorPrice,
            targetBps,
            basisBps: this.emaBasis.get(slot.symbol) ?? null,
            btc60sBps,
          });
        });
      }
    });
    for (const apply of afterCommit) apply();
  }

  private async executePlaceTasks(tasks: readonly PendingPlaceTask[], mode: WickMode, signal: AbortSignal, startCancelEpoch: number): Promise<void> {
    if (mode === 'shadow' && tasks.length >= 2) {
      this.placeShadowBatchSync(tasks, signal, startCancelEpoch);
      return;
    }
    if (mode !== 'live' || !this.aster.placeBatchLimit || tasks.length < 2) {
      await runBounded(tasks, mode === 'live' ? QUOTER_CONCURRENCY : 1, async task => {
        if (signal.aborted || this.cancelAllEpoch !== startCancelEpoch) return;
        await this.placeSlot(task, mode, signal);
      });
      return;
    }
    const batches = chunkArray(tasks, MAX_BATCH_ORDERS);
    await runBounded(batches, QUOTER_CONCURRENCY, async batch => {
      if (signal.aborted || this.cancelAllEpoch !== startCancelEpoch) return;
      if (batch.length === 1) {
        await this.placeSlot(batch[0]!, 'live', signal);
      } else {
        await this.placeBatchSlots(batch, signal, startCancelEpoch);
      }
    });
  }

  private async executeModifyTasks(tasks: readonly PendingModifyTask[], signal: AbortSignal): Promise<void> {
    const startCancelEpoch = this.cancelAllEpoch;
    if (!this.aster.modifyBatchLimit || tasks.length < 2) {
      await runBounded(tasks, QUOTER_CONCURRENCY, async task => {
        if (signal.aborted || this.cancelAllEpoch !== startCancelEpoch) return;
        await this.modifySlot(task, signal, startCancelEpoch);
      });
      return;
    }
    const batches = chunkArray(tasks, MAX_BATCH_ORDERS);
    await runBounded(batches, QUOTER_CONCURRENCY, async batch => {
      if (signal.aborted || this.cancelAllEpoch !== startCancelEpoch) return;
      if (batch.length === 1 && this.aster.modifyLimit) {
        await this.modifySlot(batch[0]!, signal, startCancelEpoch);
      } else {
        await this.modifyBatchSlots(batch, signal, startCancelEpoch);
      }
    });
  }

  private placeBatchSlots(batch: readonly PendingPlaceTask[], signal: AbortSignal, startCancelEpoch: number): Promise<void> {
    const claimed: { task: PendingPlaceTask; token: number; record: WickOrderRecord; request: LimitOrderRequest }[] = [];
    const at = this.now();
    for (const task of batch) {
      const slot = task.slot;
      if (slot.inFlight || slot.order || slot.awaitingCancelTerminal) continue;
      // Pre-filter stale/unsafe tasks before claiming so one invalid symbol does not abort healthy siblings in the same batch.
      try {
        this.assertSafeQuotePriceBeforeSend(
          slot, task.price, task.targetBps, task.tickSize, task.bookFreshnessMs, task.symbolBookFreshnessMs,
          task.shrinkTriggerBps, task.btc1mCrashBps, task.plannedBtcCrash,
        );
      } catch {
        continue;
      }
      slot.inFlight = true;
      slot.inFlightNotionalUsd = Number(mul(task.price, task.qty)) || 0;
      slot.pendingCancel = false;
      slot.cancelChecks = 0;
      const token = ++slot.opToken;
      const clientOrderId = makeOrderId('c', slot.tier);
      const record: WickOrderRecord = {
        clientOrderId,
        exchangeOrderId: null,
        mode: 'live',
        symbol: slot.symbol,
        role: 'catch',
        orderType: 'GTX',
        tier: slot.tier,
        side: slot.side,
        price: task.price,
        qty: task.qty,
        filledQty: '0',
        accountedQty: '0',
        avgPrice: null,
        anchorPrice: task.anchorPrice,
        targetBps: task.targetBps,
        status: 'new',
        positionId: null,
        createdAt: at,
        updatedAt: at,
        closedAt: null,
      };
      claimed.push({
        task,
        token,
        record,
        request: {
          clientOrderId,
          symbol: slot.symbol,
          side: slot.side,
          positionSide: 'BOTH',
          timeInForce: 'GTX',
          reduceOnly: false,
          price: task.price,
          quantity: task.qty,
        },
      });
    }
    if (claimed.length === 0) return Promise.resolve();

    return this.trackOp((async () => {
      let persisted = false;
      try {
        const results = await this.aster.placeBatchLimit!(
          this.asterAccountId,
          claimed.map(c => c.request),
          {
            signal,
            beforeSend: () => {
              if (signal.aborted || this.cancelAllEpoch !== startCancelEpoch) {
                throw new Error('批量接针挂单发送前已停止或触发全撤');
              }
              // L095 / L212: validate every slot & persist all batch intents atomically in a single SQLite tx before fetch.
              this.store.tx(() => {
                for (const { task, record } of claimed) {
                  const slot = task.slot;
                  if (slot.order || slot.awaitingCancelTerminal || slot.pendingCancel) {
                    throw new Error(`批量接针挂单发送前槽位 ${slot.key} 状态已变化`);
                  }
                  this.assertSafeQuotePriceBeforeSend(
                    slot, task.price, task.targetBps, task.tickSize, task.bookFreshnessMs, task.symbolBookFreshnessMs,
                    task.shrinkTriggerBps, task.btc1mCrashBps, task.plannedBtcCrash,
                  );
                  this.store.upsertOrder(record);
                }
              });
              for (const { task, record } of claimed) {
                this.orderToSlot.set(record.clientOrderId, task.slot.key);
                task.slot.order = record;
              }
              persisted = true;
            },
          },
        );
        const doneAt = this.now();
        for (let i = 0; i < claimed.length; i++) {
          const { task, token, record } = claimed[i]!;
          const slot = task.slot;
          const res = results[i];
          if (res?.ok) {
            const currentDb = this.store.getOrder(record.clientOrderId);
            if (!this.matchesCatch(res.report, currentDb ?? record, 'live')) {
              this.markPlacedOrderUnknown(slot, token, record, doneAt);
            } else {
              this.handleOrderUpdate(res.report, 'live', doneAt);
              slot.lastActionAt = doneAt;
            }
          } else {
            this.handlePlacedOrderError(slot, token, record, res?.error ?? new AsterOrderError('uncertain', '批量下单单条缺失', null), persisted, at, doneAt);
          }
        }
      } catch (error) {
        const errAt = this.now();
        for (const { task, token, record } of claimed) {
          this.handlePlacedOrderError(task.slot, token, record, error, persisted, at, errAt);
        }
      } finally {
        const immediateCancels: QuoteSlot[] = [];
        for (const { task, token } of claimed) {
          const slot = task.slot;
          const needsImmediateCancel = (slot.pendingCancel || this.cancelAllEpoch !== startCancelEpoch)
            && slot.opToken === token
            && slot.order !== null;
          slot.pendingCancel = false;
          slot.inFlightNotionalUsd = 0;
          if (needsImmediateCancel) {
            slot.awaitingCancelTerminal = true;
            slot.inFlight = false;
            immediateCancels.push(slot);
          } else {
            slot.inFlight = false;
            if (!slot.order && !slot.awaitingCancelTerminal) this.settleTrimSlot(slot.key);
          }
        }
        if (immediateCancels.length > 0) {
          await Promise.allSettled(immediateCancels.map(slot => this.cancelSlot(slot.key, 'live', signal, true)));
        }
      }
    })(), true);
  }

  private markPlacedOrderUnknown(slot: QuoteSlot, token: number, record: WickOrderRecord, errAt: number): void {
    const currentDb = this.store.getOrder(record.clientOrderId);
    const merged = mergeOrderMonotonic(currentDb, { ...record, status: 'unknown', updatedAt: errAt });
    this.store.upsertOrder(merged);
    if (slot.opToken === token) {
      if (isTerminalOrderStatus(merged.status)) {
        slot.order = null;
        slot.awaitingCancelTerminal = false;
        this.orderToSlot.delete(record.clientOrderId);
      } else {
        slot.order = merged;
        slot.awaitingCancelTerminal = true;
        slot.cancelChecks = 0;
      }
    }
  }

  private handlePlacedOrderError(
    slot: QuoteSlot,
    token: number,
    record: WickOrderRecord,
    error: unknown,
    persisted: boolean,
    startedAt: number,
    errAt: number,
  ): void {
    const observed = persisted ? this.store.getOrder(record.clientOrderId) : null;
    if (error instanceof AsterOrderError && error.kind === 'rejected' && !observed?.exchangeOrderId) {
      if (persisted) {
        const merged = mergeOrderMonotonic(observed, { ...record, status: 'rejected', updatedAt: errAt, closedAt: errAt });
        this.store.upsertOrder(merged);
      }
      if (slot.opToken === token) {
        slot.order = null;
        slot.awaitingCancelTerminal = false;
        this.orderToSlot.delete(record.clientOrderId);
      }
      if (error.venueCode === POST_ONLY_REJECT_CODE) {
        this.store.insertTelemetry({
          at: errAt, mode: 'live', kind: 'gtx_reject', symbol: slot.symbol,
          wsDelayMs: null, prepMs: null, roundTripMs: errAt - startedAt, expectedSlipBps: null, actualSlipBps: null,
          note: `GTX -5022 拒单 (${slot.side})`,
        });
      } else if (error.venueCode === INSUFFICIENT_MARGIN_REJECT_CODE) {
        try { this.onInsufficientMargin?.(slot.symbol); } catch { /* ignore */ }
      }
    } else if (persisted) {
      this.markPlacedOrderUnknown(slot, token, record, errAt);
    }
  }

  private modifySlot(task: PendingModifyTask, signal: AbortSignal, startCancelEpoch: number): Promise<void> {
    const slot = task.slot;
    if (slot.inFlight || slot.awaitingCancelTerminal || !slot.order || slot.order.clientOrderId !== task.order.clientOrderId) {
      return Promise.resolve();
    }
    if (!this.aster.modifyLimit) {
      return task.urgent
        ? this.cancelSlot(slot.key, 'live', signal, true, 'too_close_no_modify').then(() => undefined)
        : Promise.resolve();
    }
    const order = slot.order;
    const token = slot.opToken;
    slot.inFlight = true;
    slot.pendingCancel = false;
    return this.trackOp(this.modifySlotInner(task, order, token, signal, startCancelEpoch), true);
  }

  private async modifySlotInner(
    task: PendingModifyTask,
    order: WickOrderRecord,
    token: number,
    signal: AbortSignal,
    startCancelEpoch: number,
  ): Promise<void> {
    const { slot } = task;
    const startedAt = this.now();
    let fallbackCancel = false;
    try {
      const res = await this.aster.modifyLimit!(
        this.asterAccountId,
        {
          clientOrderId: order.clientOrderId,
          symbol: order.symbol,
          side: order.side,
          price: task.price,
          quantity: order.qty,
        },
        {
          signal,
          urgent: task.urgent,
          beforeSend: () => {
            if (
              signal.aborted
              || this.cancelAllEpoch !== startCancelEpoch
              || slot.pendingCancel
              || slot.awaitingCancelTerminal
              || slot.order?.clientOrderId !== order.clientOrderId
              || !isZero(slot.order.filledQty)
            ) {
              throw new AsterOrderError('not-sent', '改单发送前原单状态已变化', null);
            }
            this.assertSafeQuotePriceBeforeSend(
              slot, task.price, task.targetBps, task.tickSize, task.bookFreshnessMs, task.symbolBookFreshnessMs,
              task.shrinkTriggerBps, task.btc1mCrashBps, task.plannedBtcCrash,
            );
          },
        },
      );
      const doneAt = this.now();
      if ('missing' in res) {
        const queried = await this.aster.queryOrder(this.asterAccountId, order.symbol, order.clientOrderId, { signal }).catch(() => null);
        if (queried && this.matchesCatch(queried, this.store.getOrder(order.clientOrderId) ?? order, 'live')) {
          this.handleOrderUpdate(queried, 'live', doneAt);
        }
        if (slot.order?.clientOrderId === order.clientOrderId) {
          if (task.urgent) fallbackCancel = true;
          else slot.awaitingCancelTerminal = true;
        }
      } else {
        const currentDb = this.store.getOrder(order.clientOrderId);
        if (!this.matchesCatch(res, currentDb ?? order, 'live')) {
          if (task.urgent) fallbackCancel = true;
          else slot.awaitingCancelTerminal = true;
        } else {
          this.handleOrderUpdate(res, 'live', doneAt, {
            authoritativePrice: true,
            anchorPrice: task.anchorPrice,
            targetBps: task.targetBps,
          });
          slot.lastActionAt = doneAt;
        }
      }
    } catch (error) {
      const errAt = this.now();
      fallbackCancel = await this.handleModifyFailure(task, order, error, startedAt, errAt, signal);
    } finally {
      const needsCancel = fallbackCancel
        || ((slot.pendingCancel || this.cancelAllEpoch !== startCancelEpoch) && slot.opToken === token && slot.order?.clientOrderId === order.clientOrderId);
      slot.pendingCancel = false;
      slot.inFlight = false;
      if (needsCancel && slot.order?.clientOrderId === order.clientOrderId) {
        slot.awaitingCancelTerminal = true;
        await this.cancelSlot(slot.key, 'live', signal, true, task.urgent ? 'too_close_fallback' : 'modify_pending_cancel');
      }
    }
  }

  private modifyBatchSlots(batch: readonly PendingModifyTask[], signal: AbortSignal, startCancelEpoch: number): Promise<void> {
    const claimed: { task: PendingModifyTask; order: WickOrderRecord; token: number; request: ModifyLimitOrderRequest }[] = [];
    const skippedUrgent: PendingModifyTask[] = [];
    for (const task of batch) {
      const slot = task.slot;
      if (slot.inFlight || slot.awaitingCancelTerminal || !slot.order || slot.order.clientOrderId !== task.order.clientOrderId) continue;
      try {
        this.assertSafeQuotePriceBeforeSend(
          slot, task.price, task.targetBps, task.tickSize, task.bookFreshnessMs, task.symbolBookFreshnessMs,
          task.shrinkTriggerBps, task.btc1mCrashBps, task.plannedBtcCrash,
        );
      } catch {
        if (task.urgent) skippedUrgent.push(task);
        continue;
      }
      const order = slot.order;
      slot.inFlight = true;
      slot.pendingCancel = false;
      claimed.push({
        task,
        order,
        token: slot.opToken,
        request: {
          clientOrderId: order.clientOrderId,
          symbol: order.symbol,
          side: order.side,
          price: task.price,
          quantity: order.qty,
        },
      });
    }
    if (claimed.length === 0) {
      if (skippedUrgent.length > 0) {
        return runBounded(skippedUrgent, QUOTER_CONCURRENCY, async task => {
          await this.cancelSlot(task.slot.key, 'live', signal, true, 'too_close_precheck_fallback');
        });
      }
      return Promise.resolve();
    }
    const urgent = claimed.some(c => c.task.urgent);
    const startedAt = this.now();

    return this.trackOp((async () => {
      // Launch urgent precheck-skipped cancels immediately in parallel (disjoint slots from `claimed`) so a slow/timing-out
      // modifyBatchLimit never leaves dangerous near-book orders exposed until `finally`.
      const skippedCancelPromise = skippedUrgent.length > 0
        ? runBounded(skippedUrgent, QUOTER_CONCURRENCY, async task => {
            await this.cancelSlot(task.slot.key, 'live', signal, true, 'too_close_precheck_fallback');
          })
        : null;
      const fallbackCancels = new Set<string>();
      try {
        const results = await this.aster.modifyBatchLimit!(
          this.asterAccountId,
          claimed.map(c => c.request),
          {
            signal,
            urgent,
            beforeSend: () => {
              if (signal.aborted || this.cancelAllEpoch !== startCancelEpoch) {
                throw new AsterOrderError('not-sent', '批量改单发送前已停止或触发全撤', null);
              }
              for (const { task, order } of claimed) {
                const slot = task.slot;
                if (slot.pendingCancel || slot.awaitingCancelTerminal || slot.order?.clientOrderId !== order.clientOrderId || !isZero(slot.order.filledQty)) {
                  throw new AsterOrderError('not-sent', `批量改单发送前槽位 ${slot.key} 状态已变化`, null);
                }
                this.assertSafeQuotePriceBeforeSend(
                  slot, task.price, task.targetBps, task.tickSize, task.bookFreshnessMs, task.symbolBookFreshnessMs,
                  task.shrinkTriggerBps, task.btc1mCrashBps, task.plannedBtcCrash,
                );
              }
            },
          },
        );
        const doneAt = this.now();
        for (let i = 0; i < claimed.length; i++) {
          const { task, order } = claimed[i]!;
          const slot = task.slot;
          const res = results[i];
          if (res?.ok) {
            const currentDb = this.store.getOrder(order.clientOrderId);
            if (!this.matchesCatch(res.report, currentDb ?? order, 'live')) {
              if (task.urgent) fallbackCancels.add(slot.key);
              else slot.awaitingCancelTerminal = true;
            } else {
              this.handleOrderUpdate(res.report, 'live', doneAt, {
                authoritativePrice: true,
                anchorPrice: task.anchorPrice,
                targetBps: task.targetBps,
              });
              slot.lastActionAt = doneAt;
            }
          } else if (res?.missing) {
            const queried = await this.aster.queryOrder(this.asterAccountId, order.symbol, order.clientOrderId, { signal }).catch(() => null);
            if (queried && this.matchesCatch(queried, this.store.getOrder(order.clientOrderId) ?? order, 'live')) {
              this.handleOrderUpdate(queried, 'live', doneAt);
            }
            if (slot.order?.clientOrderId === order.clientOrderId) {
              if (task.urgent) fallbackCancels.add(slot.key);
              else slot.awaitingCancelTerminal = true;
            }
          } else {
            const needCancel = await this.handleModifyFailure(
              task, order, res?.error ?? new AsterOrderError('uncertain', '批量改单单条缺失', null), startedAt, doneAt, signal,
            );
            if (needCancel) fallbackCancels.add(slot.key);
          }
        }
      } catch (error) {
        const errAt = this.now();
        for (const { task, order } of claimed) {
          const needCancel = await this.handleModifyFailure(task, order, error, startedAt, errAt, signal);
          if (needCancel) fallbackCancels.add(task.slot.key);
        }
      } finally {
        const toCancel: { slot: QuoteSlot; reason: string }[] = [];
        for (const { task, order, token } of claimed) {
          const slot = task.slot;
          const needsCancel = fallbackCancels.has(slot.key)
            || ((slot.pendingCancel || this.cancelAllEpoch !== startCancelEpoch) && slot.opToken === token && slot.order?.clientOrderId === order.clientOrderId);
          slot.pendingCancel = false;
          slot.inFlight = false;
          if (needsCancel && slot.order?.clientOrderId === order.clientOrderId) {
            slot.awaitingCancelTerminal = true;
            toCancel.push({ slot, reason: task.urgent ? 'too_close_fallback' : 'modify_pending_cancel' });
          }
        }
        if (toCancel.length > 0) {
          await runBounded(toCancel, QUOTER_CONCURRENCY, async ({ slot, reason }) => {
            await this.cancelSlot(slot.key, 'live', signal, true, reason);
          });
        }
        if (skippedCancelPromise) await skippedCancelPromise;
      }
    })(), true);
  }

  private async handleModifyFailure(
    task: PendingModifyTask,
    order: WickOrderRecord,
    error: unknown,
    startedAt: number,
    errAt: number,
    signal: AbortSignal,
  ): Promise<boolean> {
    const { slot } = task;
    if (error instanceof AsterOrderError && error.venueCode === POST_ONLY_REJECT_CODE) {
      this.store.insertTelemetry({
        at: errAt, mode: 'live', kind: 'gtx_reject', symbol: slot.symbol,
        wsDelayMs: null, prepMs: null, roundTripMs: errAt - startedAt, expectedSlipBps: null, actualSlipBps: null,
        note: `改单 GTX -5022 拒单 (${slot.side})`,
      });
    }
    if (task.urgent) {
      // Dangerous near-book order: any modify failure/rejection/timeout/not-sent MUST immediately fall back to urgent DELETE.
      return slot.order?.clientOrderId === order.clientOrderId;
    }
    if ((error instanceof VenueError && error.kind === 'not-sent') || (error instanceof AsterOrderError && error.kind === 'rejected')) {
      // Lazy too_far modify never left local client or was cleanly rejected before changing resting order: keep old far order intact.
      slot.lastActionAt = errAt;
      return false;
    }
    // Uncertain modify outcome (5xx/timeout/unknown): query once to inspect venue state.
    // If order is still active at the OLD price, cancel it to eliminate delayed-PUT mutation within the 60s nonce window.
    const queried = await this.aster.queryOrder(this.asterAccountId, order.symbol, order.clientOrderId, { signal }).catch(() => null);
    if (queried && this.matchesCatch(queried, this.store.getOrder(order.clientOrderId) ?? order, 'live')) {
      const priceMatchesTarget = queried.price !== null && cmp(queried.price, task.price) === 0;
      this.handleOrderUpdate(
        queried,
        'live',
        this.now(),
        priceMatchesTarget
          ? { authoritativePrice: true, anchorPrice: task.anchorPrice, targetBps: task.targetBps }
          : { authoritativePrice: true },
      );
      if (slot.order?.clientOrderId !== order.clientOrderId) return false;
      if (priceMatchesTarget) {
        slot.lastActionAt = this.now();
        return false;
      }
      return true;
    }
    if (slot.order?.clientOrderId === order.clientOrderId) {
      slot.awaitingCancelTerminal = true;
    }
    return false;
  }

  private trackOp<T>(promise: Promise<T>, liveMutation = false): Promise<T> {
    if (liveMutation) this.markLiveQuoteMutation();
    this.inFlightOps.add(promise);
    const done = () => {
      if (liveMutation) this.markLiveQuoteMutation();
      this.inFlightOps.delete(promise);
    };
    promise.then(done, done);
    return promise;
  }

  private orderDistanceBps(orderPrice: string, refPrice: string, side: 'buy' | 'sell'): number {
    return side === 'sell' ? diffBps(orderPrice, refPrice) : diffBps(refPrice, orderPrice);
  }

  private orderDistanceBpsNum(ordPriceNum: number, refPriceNum: number, side: 'buy' | 'sell'): number {
    if (!Number.isFinite(ordPriceNum) || !Number.isFinite(refPriceNum)) return 0;
    if (side === 'sell') {
      return refPriceNum <= 0 ? 0 : ((ordPriceNum - refPriceNum) / refPriceNum) * 10_000;
    }
    return ordPriceNum <= 0 ? 0 : ((refPriceNum - ordPriceNum) / ordPriceNum) * 10_000;
  }

  private canSpendRefresh(limitPerMin: number, at: number): boolean {
    while (this.refreshStamps.length && this.refreshStamps[0]! <= at - 60_000) this.refreshStamps.shift();
    if (this.refreshStamps.length >= limitPerMin) return false;
    this.refreshStamps.push(at);
    return true;
  }

  private rejectShadowCrossedGtx(slot: QuoteSlot, price: string, at: number): boolean {
    const astBook = this.getAsterBook?.(slot.symbol, ASTER_WS_BOOK_FRESHNESS_MS);
    if (!astBook) return false;
    const crosses = slot.side === 'buy'
      ? cmp(price, astBook.ask) >= 0
      : cmp(price, astBook.bid) <= 0;
    if (!crosses) return false;
    const lastLog = this.lastShadowRejectLogAt.get(slot.key);
    if (lastLog === undefined || at < lastLog || at - lastLog >= SHADOW_GTX_REJECT_LOG_INTERVAL_MS) {
      this.lastShadowRejectLogAt.set(slot.key, at);
      this.store.insertTelemetry({
        at,
        mode: 'shadow',
        kind: 'gtx_reject',
        symbol: slot.symbol,
        wsDelayMs: null,
        prepMs: null,
        roundTripMs: 0,
        expectedSlipBps: null,
        actualSlipBps: null,
        note: `影子 GTX -5022 保护拒单 (${slot.side} @ ${price}, Aster ${astBook.bid}/${astBook.ask})`,
      });
    }
    this.emitRecord({
      at,
      symbol: slot.symbol,
      kind: 'quote_gtx_reject',
      side: slot.side,
      tier: slot.tier,
      price,
      basisBps: this.emaBasis.get(slot.symbol) ?? null,
      detail: { astBid: astBook.bid, astAsk: astBook.ask },
    });
    return true;
  }

  private tryFillShadowSlot(
    slot: QuoteSlot,
    fillPrice: string,
    tradeTime: number,
    at: number,
    availableQty: string,
    trigger?: {
      source: 'aggTrade' | 'bookTicker' | 'restDepth';
      asterBid?: string;
      asterAsk?: string;
      asterBidQty?: string | null;
      asterAskQty?: string | null;
      aggTradeId?: number | null;
      tradePrice?: string;
      tradeQty?: string;
      tradeNotionalUsd?: number;
      isBuyerMaker?: boolean | null;
    },
  ): boolean {
    const order = slot.order;
    if (
      !order
      || order.mode !== 'shadow'
      || slot.inFlight
      || slot.awaitingCancelTerminal
      || slot.pendingCancel
      || isTerminalOrderStatus(order.status)
    ) {
      return false;
    }
    if (!availableQty || cmp(availableQty, '0') <= 0) return false;
    const currentDb = this.store.getOrder(order.clientOrderId);
    if (currentDb && (currentDb.mode !== 'shadow' || currentDb.closedAt !== null || isTerminalOrderStatus(currentDb.status))) {
      return false;
    }
    const prevFilledQty = currentDb ? currentDb.filledQty : order.filledQty;
    const remaining = sub(order.qty, prevFilledQty);
    if (cmp(remaining, '0') <= 0) return false;
    const rawFill = min(remaining, availableQty);
    const fillQty = slot.commonQtyStep && !isZero(slot.commonQtyStep)
      ? floorToStep(rawFill, slot.commonQtyStep)
      : rawFill;
    if (isZero(fillQty)) return false;
    if (slot.minQty && cmp(fillQty, slot.minQty) < 0) return false;
    const minNotional = slot.minNotional && cmp(slot.minNotional, SHADOW_MIN_FILL_NOTIONAL_USD) > 0
      ? slot.minNotional
      : SHADOW_MIN_FILL_NOTIONAL_USD;
    if (cmp(mul(fillQty, fillPrice), minNotional) < 0) return false;

    const nextFilledQty = add(prevFilledQty, fillQty);
    const isFull = cmp(nextFilledQty, order.qty) >= 0;
    const nextStatus: WickOrderRecord['status'] = isFull ? 'filled' : 'partially-filled';
    const statusAt = Math.max(at, currentDb?.statusAt ?? 0);
    const closed = mergeOrderMonotonic(currentDb, {
      ...(currentDb ?? order),
      exchangeOrderId: currentDb?.exchangeOrderId ?? `shadow-${order.clientOrderId}`,
      filledQty: nextFilledQty,
      avgPrice: fillPrice,
      reportAt: statusAt,
      statusAt,
      status: nextStatus,
      updatedAt: at,
      closedAt: isFull ? at : null,
    });
    this.store.upsertOrder(closed);
    if (isFull) {
      slot.order = null;
      this.orderToSlot.delete(order.clientOrderId);
    } else {
      slot.order = closed;
    }
    const binTick = this.feed.getBook(order.symbol);
    const astBook = this.getAsterBook?.(order.symbol, ASTER_WS_BOOK_FRESHNESS_MS);
    const mom = this.feed.getMomentum(order.symbol);
    const btcMom = this.feed.getMomentum('BTCUSDT');
    this.emitRecord({
      at,
      symbol: order.symbol,
      kind: 'shadow_fill',
      side: order.side,
      tier: order.tier,
      refId: order.clientOrderId,
      price: fillPrice,
      qty: fillQty,
      anchorPrice: order.anchorPrice,
      targetBps: order.targetBps,
      basisBps: this.emaBasis.get(order.symbol) ?? null,
      spreadBps: binTick ? Number(this.orderDistanceBps(fillPrice, binTick.mid, order.side).toFixed(2)) : null,
      mom1sBps: mom.change1sBps,
      mom5sBps: mom.change5sBps,
      btc60sBps: btcMom.range60sBps,
      detail: {
        trigger: trigger?.source ?? 'unknown',
        orderAgeMs: Math.max(0, at - order.createdAt),
        tradeTime,
        fillQty,
        cumulativeFilledQty: nextFilledQty,
        orderQty: order.qty,
        availableQty,
        partial: !isFull,
        binBid: binTick?.bid ?? null,
        binAsk: binTick?.ask ?? null,
        binBidQty: binTick?.bidQty ?? null,
        binAskQty: binTick?.askQty ?? null,
        astBid: astBook?.bid ?? trigger?.asterBid ?? null,
        astAsk: astBook?.ask ?? trigger?.asterAsk ?? null,
        astBidQty: astBook?.bidQty ?? trigger?.asterBidQty ?? null,
        astAskQty: astBook?.askQty ?? trigger?.asterAskQty ?? null,
        ...(trigger?.source === 'aggTrade'
          ? {
              aggTradeId: trigger.aggTradeId ?? null,
              tradePrice: trigger.tradePrice ?? null,
              tradeQty: trigger.tradeQty ?? null,
              tradeNotionalUsd: trigger.tradeNotionalUsd ?? null,
              isBuyerMaker: trigger.isBuyerMaker ?? null,
            }
          : {}),
      },
    });
    this.onFill({
      clientOrderId: order.clientOrderId,
      exchangeOrderId: closed.exchangeOrderId,
      symbol: order.symbol,
      side: order.side,
      filledQty: nextFilledQty,
      quantity: order.qty,
      avgPrice: fillPrice,
      reportAt: statusAt,
      statusAt,
      status: nextStatus,
      tradeTime,
      receivedAt: at,
      mode: 'shadow',
    });
    return true;
  }

  private placeSlot(task: PendingPlaceTask, mode: WickMode, signal: AbortSignal): Promise<void> {
    const slot = task.slot;
    if (slot.inFlight || slot.order || slot.awaitingCancelTerminal) return Promise.resolve();
    slot.inFlight = true;
    slot.inFlightNotionalUsd = Number(mul(task.price, task.qty)) || 0;
    slot.pendingCancel = false;
    slot.cancelChecks = 0;
    const token = ++slot.opToken;
    const startCancelEpoch = this.cancelAllEpoch;
    return this.trackOp(this.placeSlotInner(task, token, startCancelEpoch, mode, signal), mode === 'live');
  }

  private async placeSlotInner(
    task: PendingPlaceTask,
    token: number,
    startCancelEpoch: number,
    mode: WickMode,
    signal: AbortSignal,
  ): Promise<void> {
    const { slot, price, qty, anchorPrice, targetBps, tickSize, bookFreshnessMs, symbolBookFreshnessMs, shrinkTriggerBps, btc1mCrashBps, plannedBtcCrash } = task;
    const at = this.now();
    const clientOrderId = makeOrderId('c', slot.tier);
    const record: WickOrderRecord = {
      clientOrderId,
      exchangeOrderId: null,
      mode,
      symbol: slot.symbol,
      role: 'catch',
      orderType: 'GTX',
      tier: slot.tier,
      side: slot.side,
      price,
      qty,
      filledQty: '0',
      accountedQty: '0',
      avgPrice: null,
      anchorPrice,
      targetBps,
      status: 'new',
      positionId: null,
      createdAt: at,
      updatedAt: at,
      closedAt: null,
    };

    let persisted = false;
    try {
      if (mode === 'shadow') {
        if (slot.pendingCancel || this.cancelAllEpoch !== startCancelEpoch) return;
        if (this.rejectShadowCrossedGtx(slot, price, at)) return;
        this.store.upsertOrder(record);
        slot.order = record;
        this.orderToSlot.set(clientOrderId, slot.key);
        slot.lastActionAt = at;
        this.emitRecord({
          at,
          symbol: slot.symbol,
          kind: 'quote_place',
          side: slot.side,
          tier: slot.tier,
          refId: clientOrderId,
          price,
          qty,
          anchorPrice,
          targetBps,
          basisBps: this.emaBasis.get(slot.symbol) ?? null,
          btc60sBps: this.feed.getMomentum('BTCUSDT').range60sBps,
        });
        return;
      }

      const report = await this.aster.placeLimit(
        this.asterAccountId,
        {
          clientOrderId,
          symbol: slot.symbol,
          side: slot.side,
          positionSide: 'BOTH',
          timeInForce: 'GTX',
          reduceOnly: false,
          price,
          quantity: qty,
        },
        {
          signal,
          beforeSend: () => {
            if (signal.aborted || slot.order || slot.awaitingCancelTerminal || slot.pendingCancel || this.cancelAllEpoch !== startCancelEpoch) throw new Error('接针挂单在发送前已停止或原单待核对');
            this.assertSafeQuotePriceBeforeSend(
              slot, price, targetBps, tickSize, bookFreshnessMs, symbolBookFreshnessMs, shrinkTriggerBps, btc1mCrashBps, plannedBtcCrash,
            );
            this.store.upsertOrder(record);
            this.orderToSlot.set(clientOrderId, slot.key);
            slot.order = record;
            persisted = true;
          },
        },
      );

      const doneAt = this.now();
      const currentDb = this.store.getOrder(clientOrderId);
      if (!this.matchesCatch(report, currentDb ?? record, mode)) throw new Error('Aster 接针回报与原委托不符');
      this.handleOrderUpdate(report, mode, doneAt);
      slot.lastActionAt = doneAt;
    } catch (error) {
      const errAt = this.now();
      const observed = persisted ? this.store.getOrder(clientOrderId) : null;
      if (error instanceof AsterOrderError && error.kind === 'rejected' && !observed?.exchangeOrderId) {
        if (persisted) {
          const merged = mergeOrderMonotonic(observed, { ...record, status: 'rejected', updatedAt: errAt, closedAt: errAt });
          this.store.upsertOrder(merged);
        }
        if (slot.opToken === token) {
          slot.order = null;
          slot.awaitingCancelTerminal = false;
          this.orderToSlot.delete(clientOrderId);
        }
        if (error.venueCode === POST_ONLY_REJECT_CODE) {
          this.store.insertTelemetry({
            at: errAt, mode, kind: 'gtx_reject', symbol: slot.symbol,
            wsDelayMs: null, prepMs: null, roundTripMs: errAt - at, expectedSlipBps: null, actualSlipBps: null,
            note: `GTX -5022 拒单 (${slot.side})`,
          });
        } else if (error.venueCode === INSUFFICIENT_MARGIN_REJECT_CODE) {
          try { this.onInsufficientMargin?.(slot.symbol); } catch { /* ignore */ }
        }
      } else if (persisted) {
        // Uncertain: mark unknown and leave awaiting cancel/reconcile unless WS already settled it
        const currentDb = this.store.getOrder(clientOrderId);
        const merged = mergeOrderMonotonic(currentDb, { ...record, status: 'unknown', updatedAt: errAt });
        this.store.upsertOrder(merged);
        if (slot.opToken === token) {
          if (isTerminalOrderStatus(merged.status)) {
            slot.order = null;
            slot.awaitingCancelTerminal = false;
            this.orderToSlot.delete(clientOrderId);
          } else {
            slot.order = merged;
            slot.awaitingCancelTerminal = true;
            slot.cancelChecks = 0;
          }
        }
      }
    } finally {
      const needsImmediateCancel = (slot.pendingCancel || this.cancelAllEpoch !== startCancelEpoch)
        && slot.opToken === token
        && slot.order !== null;
      slot.pendingCancel = false;
      slot.inFlightNotionalUsd = 0;
      if (needsImmediateCancel) {
        slot.awaitingCancelTerminal = true;
        slot.inFlight = false;
        await this.cancelSlot(slot.key, mode, signal, true);
      } else {
        slot.inFlight = false;
        if (mode === 'live' && !slot.order && !slot.awaitingCancelTerminal) this.settleTrimSlot(slot.key);
      }
    }
  }

  private cancelSlot(key: string, mode: WickMode, signal: AbortSignal, urgent: boolean, reason?: string): Promise<boolean> {
    const slot = this.slots.get(key);
    if (!slot) return Promise.resolve(true);
    if (slot.inFlight) {
      // Mark deferred cancel so an in-flight placeSlot cancels immediately upon resolution (Round-2 P0-1)
      slot.pendingCancel = true;
      return Promise.resolve(false);
    }
    if (!slot.order) return Promise.resolve(true);
    const order = slot.order;
    const token = slot.opToken;
    slot.inFlight = true;
    slot.awaitingCancelTerminal = true;
    const attemptAt = this.now();
    slot.lastCancelAttemptAt = attemptAt;
    if (slot.cancelOrderId !== order.clientOrderId || slot.cancelStartedAt === null) {
      slot.cancelOrderId = order.clientOrderId;
      slot.cancelStartedAt = attemptAt;
      slot.cancelUrgent = urgent;
    } else if (urgent) {
      slot.cancelUrgent = true;
    }
    // Track in-flight cancelSlot inside inFlightOps so cancelAll/drain waits for completion instead of aborting mid-flight (Round-3 P0-1)
    return this.trackOp(this.cancelSlotInner(slot, order, token, mode, signal, urgent, reason), mode === 'live');
  }

  private async cancelSlotInner(
    slot: QuoteSlot,
    order: WickOrderRecord,
    token: number,
    mode: WickMode,
    signal: AbortSignal,
    urgent: boolean,
    reason?: string,
  ): Promise<boolean> {
    const startedAt = this.now();

    try {
      const orderMode = order.mode;
      if (orderMode === 'shadow') {
        const dbOrder = this.store.getOrder(order.clientOrderId);
        const cancelStatusAt = Math.max(startedAt, dbOrder?.statusAt ?? 0);
        const closed = mergeOrderMonotonic(dbOrder, {
          ...(dbOrder ?? order), status: 'canceled', statusAt: cancelStatusAt, updatedAt: startedAt, closedAt: startedAt,
        });
        this.store.upsertOrder(closed);
        if (slot.opToken === token) {
          slot.order = null;
          slot.awaitingCancelTerminal = false;
          slot.cancelStartedAt = null;
          slot.cancelOrderId = null;
          slot.cancelUrgent = false;
          this.orderToSlot.delete(order.clientOrderId);
        }
        this.emitRecord({
          at: startedAt,
          symbol: order.symbol,
          kind: 'quote_cancel',
          side: order.side,
          tier: order.tier,
          refId: order.clientOrderId,
          price: order.price,
          qty: order.qty,
          anchorPrice: order.anchorPrice,
          targetBps: order.targetBps,
          basisBps: this.emaBasis.get(order.symbol) ?? null,
          detail: {
            urgent,
            reason: reason ?? (urgent ? 'urgent' : 'reprice'),
            orderAgeMs: Math.max(0, startedAt - order.createdAt),
          },
        });
        return true;
      }

      const res = await this.aster.cancelOrder(
        this.asterAccountId,
        order.symbol,
        order.clientOrderId,
        {
          signal,
          urgent,
          beforeSend: () => {
            const cur = this.store.getOrder(order.clientOrderId) ?? order;
            // Preserve `unknown` status in DB so 10s request validity protection is NEVER bypassed (Round-3 P1-1)
            if (cur.statusAt == null && !isTerminalOrderStatus(cur.status) && cur.status !== 'unknown') {
              this.store.upsertOrder({ ...cur, status: 'canceling', statusAt: null, updatedAt: this.now() });
            }
          },
        },
      );
      const doneAt = this.now();
      const report = 'missing' in res
        ? await this.aster.queryOrder(this.asterAccountId, order.symbol, order.clientOrderId, { signal })
        : res;
      if (report && this.matchesCatch(report, this.store.getOrder(order.clientOrderId) ?? order, 'live')) this.handleOrderUpdate(report, 'live', doneAt);
      // A terminal WS event may have arrived during DELETE/query. Absence is never a receipt.
      if (slot.order?.clientOrderId === order.clientOrderId) return this.unconfirmedCancel(slot, order);
      if (slot.cancelOrderId === order.clientOrderId && slot.cancelStartedAt !== null) {
        const finalRow = this.store.getOrder(order.clientOrderId);
        const totalCancelMs = Math.max(0, this.now() - slot.cancelStartedAt);
        const wasUrgent = slot.cancelUrgent || urgent;
        slot.cancelStartedAt = null;
        slot.cancelOrderId = null;
        slot.cancelUrgent = false;
        if (!finalRow || finalRow.status === 'canceled' || finalRow.status === 'expired') {
          this.store.insertTelemetry({
            at: doneAt, mode: orderMode, kind: 'cancel', symbol: order.symbol,
            wsDelayMs: null, prepMs: null, roundTripMs: totalCancelMs, expectedSlipBps: null, actualSlipBps: null,
            note: wasUrgent ? '紧急撤单' : '惰性改挂撤单',
          });
        }
      }
      return true;
    } catch {
      if (slot.order?.clientOrderId !== order.clientOrderId) {
        if (slot.cancelOrderId === order.clientOrderId && slot.cancelStartedAt !== null) {
          const finalRow = this.store.getOrder(order.clientOrderId);
          const nowAt = this.now();
          const totalCancelMs = Math.max(0, nowAt - slot.cancelStartedAt);
          const wasUrgent = slot.cancelUrgent || urgent;
          slot.cancelStartedAt = null;
          slot.cancelOrderId = null;
          slot.cancelUrgent = false;
          if (!finalRow || finalRow.status === 'canceled' || finalRow.status === 'expired') {
            this.store.insertTelemetry({
              at: nowAt, mode: order.mode, kind: 'cancel', symbol: order.symbol,
              wsDelayMs: null, prepMs: null, roundTripMs: totalCancelMs, expectedSlipBps: null, actualSlipBps: null,
              note: wasUrgent ? '紧急撤单' : '惰性改挂撤单',
            });
          }
        }
        return true;
      }
      return this.unconfirmedCancel(slot, order);
    } finally {
      slot.inFlight = false;
    }
  }
}
