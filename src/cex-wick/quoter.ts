// Single-venue bilateral far-out GTX ladder quoter for cex-wick (one instance per active CatchVenueAdapter).
// Preserves EMA basis smoothing, monotonic HTTP/WS order merging, strict Phase A->B cancel discipline,
// hysteresis re-quoting, momentum circuit breaker, per-venue margin budget, and trade-only shadow fills (Day-1 fix).
import { VenueError } from '../connector.ts';
import { add, cmp, floorToStep, isZero, min, mul, sub } from '../decimal.ts';
import type { BinanceBookFeed, MomentumMetrics } from './binance-feed.ts';
import type { WickStore } from './store.ts';
import {
  clampToPercentFilter,
  diffBps,
  makeCatchClientOrderId,
  midDecimal,
  priceAtOffsetBps,
  qtyFromNotional,
  type CatchVenueId,
  type LiveBookTick,
  type UniverseSymbolEntry,
  type WickConfig,
  type WickMode,
  type WickOrderRecord,
  type WickRecordingEventInput,
  type WickSymbolBudgetState,
} from './types.ts';
import {
  CatchVenueOrderError,
  type CatchVenueAdapter,
  type VenueBatchOrderResult,
  type VenueBookTick,
  type VenueLimitOrderRequest,
  type VenueModifyOrderRequest,
  type VenueOpenOrderSummary,
  type VenueOrderReport,
  type VenueTrade,
} from './venues/types.ts';

const EMA_ALPHA = 0.08;
const MAX_EMA_BASIS_BPS = 25;
const MIN_BARE_BOOK_SAFE_BPS = 15;
const MAX_CANCEL_CHECKS = 3;
const BASIS_POLL_BATCH_SIZE = 8;
const EMA_SAMPLE_MIN_INTERVAL_MS = 10_000;
const SHADOW_GTX_REJECT_LOG_INTERVAL_MS = 30_000;
const VENUE_WS_BOOK_FRESHNESS_MS = 30_000;
const BASIS_DYNAMIC_SAMPLE_TTL_MS = 120_000;
const BASIS_UNPAUSE_RATIO = 0.8;
const SHADOW_MIN_FILL_NOTIONAL_USD = '5';
const MODIFY_MAX_NOTIONAL_DRIFT_RATIO = 0.25;
const QUOTER_CONCURRENCY = 4;
const ALL_OPEN_CANCEL_COOLDOWN_MS = 5_000;
const ALL_OPEN_SETTLE_WAIT_MS = 100;
const MAX_SHADOW_TRADE_CLOCK_SKEW_MS = 2_000;

export interface QuoteMarginBudgetInput {
  enterBudgetUsd: number;
  retainBudgetUsd: number;
  allowNewPlaces: boolean;
  quoteMarginFactor: 1 | 2;
  effectiveLeverageOf: (symbol: string) => number | null | undefined;
  extraOccupiedMarginUsd?: number;
  /** Optional cross-venue remaining global cap before adding new symbols. */
  globalRemainingNotionalUsd?: number;
  globalRemainingActiveSymbols?: number;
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
  const cap = Math.max(1, size);
  for (let i = 0; i < items.length; i += cap) out.push(items.slice(i, i + cap));
  return out;
}

export function isTerminalOrderStatus(status: WickOrderRecord['status']): boolean {
  return TERMINAL_ORDER_STATES.has(status);
}

export function assertWickReport(
  report: VenueOpenOrderSummary | VenueOrderReport,
  original: WickOrderRecord | null,
  expectedVenue: CatchVenueId,
  role: WickOrderRecord['role'],
  mode: WickMode,
): void {
  if (report.venue !== expectedVenue || !report.clientOrderId || !report.orderId || !report.symbol ||
      report.positionSide !== 'BOTH' || cmp(report.quantity, '0') <= 0 || cmp(report.filledQuantity, '0') < 0 ||
      cmp(report.filledQuantity, report.quantity) > 0 ||
      (report.status === 'filled' && cmp(report.filledQuantity, report.quantity) !== 0) ||
      ((report.status === 'new' || report.status === 'rejected') && !isZero(report.filledQuantity)) ||
      (original && (original.venue !== report.venue || original.clientOrderId !== report.clientOrderId ||
        original.role !== role || original.mode !== mode || original.symbol !== report.symbol ||
        original.side !== report.side || cmp(original.qty, report.quantity) !== 0 ||
        (original.exchangeOrderId !== null && original.exchangeOrderId !== report.orderId)))) {
    throw new Error(`${expectedVenue.toUpperCase()} 回报与原委托身份或累计数量不符`);
  }
}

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
      feeUsd: incoming.feeUsd ?? null,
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
    status = growth < 0 ? 'unknown' : incoming.status;
    statusAt = eventAt;
  } else if (eventAt === lastStatusAt && growth >= 0) {
    if (incoming.status === 'unknown' && priorTerminal && growth === 0) {
      // Never downgrade terminal to unknown at equal exchange timestamp.
    } else if (existing.mode === 'shadow' && priorTerminal && !terminal && growth === 0) {
      // Never reopen terminal shadow order at equal timestamp.
    } else if (growth > 0 || existing.exchangeOrderId === null || existing.mode === 'shadow' || !terminal || status === incoming.status) {
      status = incoming.status;
    } else if (priorTerminal) {
      status = 'unknown';
    }
  } else if (growth > 0 && (priorTerminal || status === 'new')) {
    status = 'unknown';
  } else if (eventAt === null && incoming.exchangeOrderId && priorTerminal && !terminal && growth >= 0) {
    status = 'unknown';
  }
  const priced = incoming.avgPrice !== null;
  const needsStatusCheck = !!existing.needsStatusCheck && !(eventAt !== null && (lastStatusAt === null || eventAt >= lastStatusAt)
    && growth >= 0 && incoming.exchangeOrderId && incoming.status === status);
  const usePrice = growth > 0 || (growth === 0 && priced &&
    (existing.avgPrice === null || (incoming.reportAt ?? 0) >= (existing.reportAt ?? 0)));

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
    feeUsd: incoming.feeUsd !== undefined && incoming.feeUsd !== null ? incoming.feeUsd : (existing.feeUsd ?? null),
    reportAt: usePrice ? (priced ? incoming.reportAt ?? null : null) : existing.reportAt,
    statusAt,
    needsStatusCheck,
    status,
    positionId: incoming.positionId ?? existing.positionId,
    updatedAt: Math.max(existing.updatedAt, incoming.updatedAt),
    closedAt: !needsStatusCheck && isTerminalOrderStatus(status) ? existing.closedAt ?? incoming.closedAt ?? incoming.updatedAt : null,
  };
}

export function recordWickOpenSnapshot(
  store: WickStore,
  open: VenueOpenOrderSummary,
  original: WickOrderRecord,
  at: number,
): WickOrderRecord {
  const current = store.getOrder(original.clientOrderId) ?? original;
  assertWickReport(open, current, original.venue, original.role, 'live');
  const merged = mergeOrderMonotonic(current, {
    ...current,
    exchangeOrderId: open.orderId,
    price: open.price ?? current.price,
    priceAt: open.price !== null ? (open.updateTime ?? null) : (current.priceAt ?? null),
    filledQty: open.filledQuantity,
    avgPrice: null,
    reportAt: null,
    statusAt: open.updateTime ?? null,
    status: open.status,
    updatedAt: at,
    closedAt: null,
  });
  if (current.status !== merged.status || current.statusAt !== merged.statusAt || current.closedAt !== merged.closedAt ||
      current.needsStatusCheck !== merged.needsStatusCheck || current.exchangeOrderId !== merged.exchangeOrderId ||
      current.price !== merged.price || current.priceAt !== merged.priceAt ||
      cmp(current.filledQty, merged.filledQty) !== 0) {
    store.upsertOrder(merged);
  }
  return merged;
}

export type QuoterVenueApi = Pick<
  CatchVenueAdapter,
  'venue' | 'orderPrefix' | 'maxBatchOrders' | 'supportsInPlaceModify' | 'placeLimit' | 'cancelOrder' | 'queryOrder' | 'depth'
  | 'modifyLimit' | 'placeBatchLimit' | 'modifyBatchLimit' | 'cancelAllOpenOrders'
>;

export interface QuoterFillEvent {
  venue: CatchVenueId;
  clientOrderId: string;
  exchangeOrderId: string | null;
  symbol: string;
  side: 'buy' | 'sell';
  filledQty: string;
  quantity?: string;
  avgPrice: string | null;
  feeUsd?: string | null;
  reportAt?: number;
  statusAt?: number | null;
  status: WickOrderRecord['status'];
  tradeTime: number;
  receivedAt: number;
  mode: WickMode;
}

export interface QuoterDeps {
  assertCredentialsIntact?: () => void;
  venue: CatchVenueId;
  adapter: QuoterVenueApi;
  feed: BinanceBookFeed;
  getVenueBook?: (symbol: string, maxAgeMs?: number) => VenueBookTick | null;
  store: WickStore;
  onFill: (fill: QuoterFillEvent) => void;
  onRecordEvent?: (ev: WickRecordingEventInput) => void;
  onHaltRequired?: (reason: string) => void;
  canCancelAllOnSymbol?: (symbol: string) => boolean;
  onSlotReleased?: (symbol: string) => void;
  onInsufficientMargin?: (symbol: string) => void;
  onBudgetTrimSettled?: () => void;
  now?: () => number;
}

interface QuoteSlot {
  key: string;
  symbol: string;
  side: 'buy' | 'sell';
  tier: 1;
  order: WickOrderRecord | null;
  inFlight: boolean;
  inFlightNotionalUsd: number;
  awaitingCancelTerminal: boolean;
  pendingCancel: boolean;
  opToken: number;
  cancelChecks: number;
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
  venue: CatchVenueId;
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

type SymbolSlotTuple = [QuoteSlot | undefined, QuoteSlot | undefined];

export class WickQuoter {
  readonly venue: CatchVenueId;
  private readonly adapter: QuoterVenueApi;
  private readonly feed: BinanceBookFeed;
  private readonly getVenueBook?: (symbol: string, maxAgeMs?: number) => VenueBookTick | null;
  private readonly store: WickStore;
  private readonly onFill: (fill: QuoterFillEvent) => void;
  private readonly onRecordEvent?: (ev: WickRecordingEventInput) => void;
  private readonly onHaltRequired?: (reason: string) => void;
  private readonly canCancelAllOnSymbol: (symbol: string) => boolean;
  private readonly assertCredentialsIntact?: () => void;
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
    this.venue = deps.venue;
    this.adapter = deps.adapter;
    this.feed = deps.feed;
    this.getVenueBook = deps.getVenueBook;
    this.store = deps.store;
    this.onFill = deps.onFill;
    this.onRecordEvent = deps.onRecordEvent;
    this.onHaltRequired = deps.onHaltRequired;
    this.canCancelAllOnSymbol = deps.canCancelAllOnSymbol ?? (() => false);
    this.assertCredentialsIntact = deps.assertCredentialsIntact;
    this.onSlotReleased = deps.onSlotReleased;
    this.onInsufficientMargin = deps.onInsufficientMargin;
    this.onBudgetTrimSettled = deps.onBudgetTrimSettled;
    this.now = deps.now ?? Date.now;
  }

  hasUnsettledLiveSlots(): boolean {
    for (const slot of this.slots.values()) {
      // A cancel requested after the WS terminal but before HTTP completion can outlive its order.
      if (slot.inFlight || slot.awaitingCancelTerminal || (slot.pendingCancel && slot.order !== null)) return true;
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
        if (ord.venue !== this.venue || ord.role !== 'catch' || ord.mode !== 'live' || trackedIds.has(ord.clientOrderId)) continue;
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

  private emitRecord(ev: Omit<WickRecordingEventInput, 'venue'>): void {
    try { this.onRecordEvent?.({ ...ev, venue: this.venue }); } catch { /* ignore */ }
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

  observeVenueMid(symbol: string, venueMid: string, binanceMid: string): number {
    const rawBps = diffBps(venueMid, binanceMid);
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

  getFreshLiveBasisBps(symbol: string, scannedAt = 0): number | null {
    const samples = this.basisSamples.get(symbol);
    if (!samples?.length) return null;
    const at = this.now();
    const last = samples.at(-1)!;
    if (last.at <= scannedAt || last.at > at || at - last.at > BASIS_DYNAMIC_SAMPLE_TTL_MS) return null;
    return Number(last.rawBps.toFixed(2));
  }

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
   * Handle catch-venue public book ticker: updates throttled EMA basis ONLY.
   * Day-1 shadow fidelity fix: NEVER triggers virtual fills on BBO ticks.
   */
  handleVenueBookTicker(tick: VenueBookTick, config: WickConfig): void {
    if (tick.venue !== this.venue) return;
    const at = this.now();
    const lastSample = this.lastEmaSampleAt.get(tick.symbol);
    if (lastSample === undefined || at < lastSample || at - lastSample >= EMA_SAMPLE_MIN_INTERVAL_MS) {
      const binTick = this.feed.getFreshBook(tick.symbol, config.bookFreshnessMs, config.symbolBookFreshnessMs);
      if (binTick) this.observeVenueMid(tick.symbol, tick.mid, binTick.mid);
    }
  }

  /**
   * Handle catch-venue public trade stream for shadow mode ONLY.
   * This is the SOLE trigger for shadow catch fills (never fills from bookTicker or REST depth).
   * Enforces timestamp anti-stale guard and directional trade-through matching:
   * - Buy limit fills if tradePrice < orderPrice, or == orderPrice when isBuyerMaker !== false
   * - Sell limit fills if tradePrice > orderPrice, or == orderPrice when isBuyerMaker !== true
   */
  handleVenueTrade(trade: VenueTrade, mode: WickMode, allowShadowFill: boolean): void {
    if (trade.venue !== this.venue || mode !== 'shadow' || !allowShadowFill) return;
    const symSlots = this.slotsBySymbol.get(trade.symbol);
    if (!symSlots) return;
    if (!trade.qty || cmp(trade.qty, '0') <= 0) return;
    const at = this.now();
    for (let i = 0; i < 2; i++) {
      const slot = symSlots[i];
      const ord = slot?.order;
      if (!slot || !ord || ord.mode !== 'shadow') continue;
      if (trade.receivedAt < ord.createdAt) continue;
      if (trade.tradeTime > 0 && trade.tradeTime < ord.createdAt - MAX_SHADOW_TRADE_CLOCK_SKEW_MS) continue;
      const priceCmp = cmp(trade.price, ord.price);
      const hit = slot.side === 'buy'
        ? priceCmp < 0 || (priceCmp === 0 && trade.isBuyerMaker !== false)
        : priceCmp > 0 || (priceCmp === 0 && trade.isBuyerMaker !== true);
      if (!hit) continue;
      this.tryFillShadowSlot(slot, ord.price, trade.tradeTime || at, at, trade.qty, {
        tradeId: trade.tradeId,
        tradePrice: trade.price,
        tradeQty: trade.qty,
        tradeNotionalUsd: Number(mul(trade.price, trade.qty)),
        isBuyerMaker: trade.isBuyerMaker,
      });
    }
  }

  anchorPriceFor(symbol: string, binTick: LiveBookTick, tickSize: string): string {
    const basis = this.emaBasis.get(symbol) ?? 0;
    return priceAtOffsetBps(binTick.mid, basis, tickSize, 'floor');
  }

  handleBookTick(tick: LiveBookTick, momentum: MomentumMetrics, config: WickConfig, mode: WickMode, allowQuoting: boolean, signal: AbortSignal): void {
    if (!allowQuoting) return;
    const at = this.now();
    const cooldownMs = config.momentumCooldownSec * 1_000;
    let entry = this.momentumCool.get(tick.symbol);

    if (momentum.change1sBps <= -config.momentum1sBps || momentum.change5sBps <= -config.momentum5sBps) {
      if (!entry) { entry = { buyUntil: 0, sellUntil: 0 }; this.momentumCool.set(tick.symbol, entry); }
      const freshTrigger = entry.buyUntil <= at;
      entry.buyUntil = Math.max(entry.buyUntil, at + cooldownMs);
      if (freshTrigger) {
        this.store.insertTelemetry({
          at, venue: this.venue, mode, kind: 'momentum_cancel', symbol: tick.symbol,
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

    if (momentum.change1sBps >= config.momentum1sBps || momentum.change5sBps >= config.momentum5sBps) {
      if (!entry) { entry = { buyUntil: 0, sellUntil: 0 }; this.momentumCool.set(tick.symbol, entry); }
      const freshTrigger = entry.sellUntil <= at;
      entry.sellUntil = Math.max(entry.sellUntil, at + cooldownMs);
      if (freshTrigger) {
        this.store.insertTelemetry({
          at, venue: this.venue, mode, kind: 'momentum_cancel', symbol: tick.symbol,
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
    const venueCfg = config.venues[this.venue];
    const venueUniverse = universe.filter(u => u.venue === this.venue);
    const activeBySymbol = new Map(venueUniverse.map(u => [u.symbol, u]));
    const btcMom = this.feed.getMomentum('BTCUSDT');
    const btcCrash = btcMom.range60sBps >= config.btc1mCrashBps;

    const inactiveCancels: PendingCancelTask[] = [];
    for (const slot of this.slots.values()) {
      if (!slot.order || slot.inFlight || slot.awaitingCancelTerminal) continue;
      const entry = activeBySymbol.get(slot.symbol);
      const basisPaused = entry ? this.isBasisPaused(entry, config, universeScannedAt) : false;
      if (!canOpenNew || !venueCfg.enabled || !entry || blockedSymbols.has(slot.symbol) || basisPaused || entry.fundingPaused) {
        inactiveCancels.push({ slot, urgent: true, reason: 'inactive_or_blocked' });
      }
    }
    if (inactiveCancels.length > 0) {
      await this.executeCancelTasks(inactiveCancels, mode, signal);
    }
    if (!canOpenNew || !venueCfg.enabled || signal.aborted || this.cancelAllEpoch !== startCancelEpoch) {
      if (!canOpenNew || !venueCfg.enabled) this.lastBudgetStates.clear();
      return;
    }

    const urgentCancels: PendingCancelTask[] = [];
    const urgentModifies: PendingModifyTask[] = [];
    const lazyCancels: PendingCancelTask[] = [];
    const lazyModifies: PendingModifyTask[] = [];
    const places: PendingPlaceTask[] = [];
    this.lastBudgetStates.clear();

    const eligibleEntries: { entry: UniverseSymbolEntry; binTick: LiveBookTick; profile: WickConfig['venues']['gate']['tierA']; levelUsd: number; venueWidePauseNew: boolean }[] = [];
    const eligibleSet = new Set<string>();
    const wideCancelBps = Math.max(venueCfg.maxSpreadBps * 1.5, 50);

    for (const entry of venueUniverse) {
      if (signal.aborted || this.cancelAllEpoch !== startCancelEpoch) return;
      if (blockedSymbols.has(entry.symbol) || this.isBasisPaused(entry, config, universeScannedAt) || entry.fundingPaused) continue;
      const binTick = this.feed.getFreshBook(entry.symbol, config.bookFreshnessMs, config.symbolBookFreshnessMs);
      if (!binTick) {
        const tuple = this.slotsBySymbol.get(entry.symbol);
        if (tuple) {
          for (const slot of tuple) {
            if (!slot) continue;
            if (slot.inFlight) { slot.pendingCancel = true; continue; }
            if (slot.order && !slot.awaitingCancelTerminal) urgentCancels.push({ slot, urgent: true, reason: 'stale_book' });
          }
        }
        continue;
      }
      const venueBook = this.getVenueBook?.(entry.symbol, VENUE_WS_BOOK_FRESHNESS_MS) ?? null;
      const venueSpreadBps = venueBook ? diffBps(venueBook.ask, venueBook.bid) : null;
      if (venueSpreadBps !== null && Number.isFinite(venueSpreadBps) && venueSpreadBps > wideCancelBps) {
        const tuple = this.slotsBySymbol.get(entry.symbol);
        if (tuple) {
          for (const slot of tuple) {
            if (!slot) continue;
            if (slot.inFlight) { slot.pendingCancel = true; continue; }
            if (slot.order && !slot.awaitingCancelTerminal) urgentCancels.push({ slot, urgent: true, reason: 'venue_wide_spread' });
          }
        }
        continue;
      }
      const venueWidePauseNew = venueSpreadBps !== null && Number.isFinite(venueSpreadBps) && venueSpreadBps > venueCfg.maxSpreadBps;
      const profile = entry.tier === 'A' ? venueCfg.tierA : entry.tier === 'B' ? venueCfg.tierB : venueCfg.tierC;
      const rawLevelUsd = Math.min(profile.notionalUsd, profile.maxSymbolSideUsd);
      const depthCapUsd = entry.catchDepth50BpsUsd > 0 ? entry.catchDepth50BpsUsd * 0.4 : rawLevelUsd;
      const levelUsd = Math.min(rawLevelUsd, depthCapUsd);
      if (levelUsd <= 0) {
        const tuple = this.slotsBySymbol.get(entry.symbol);
        if (tuple) {
          for (const slot of tuple) {
            if (!slot) continue;
            if (slot.inFlight) { slot.pendingCancel = true; continue; }
            if (slot.order && !slot.awaitingCancelTerminal) urgentCancels.push({ slot, urgent: true, reason: 'tier_disabled' });
          }
        }
        continue;
      }
      eligibleEntries.push({ entry, binTick, profile, levelUsd, venueWidePauseNew });
      eligibleSet.add(entry.symbol);
    }

    const pendingCancelSlotKeys = new Set<string>();
    for (const t of urgentCancels) pendingCancelSlotKeys.add(t.slot.key);

    let unmanagedOccupiedMarginUsd = marginBudget?.extraOccupiedMarginUsd ?? 0;
    let totalLiveOccupiedMarginUsd = marginBudget?.extraOccupiedMarginUsd ?? 0;
    let unmanagedNotionalUsd = 0;
    let unmanagedActiveSymbols = 0;

    for (const [symbol, tuple] of this.slotsBySymbol.entries()) {
      const buyNotional = tuple[0] && !pendingCancelSlotKeys.has(tuple[0].key) ? this.slotOccupiedNotionalUsd(tuple[0]) : 0;
      const sellNotional = tuple[1] && !pendingCancelSlotKeys.has(tuple[1].key) ? this.slotOccupiedNotionalUsd(tuple[1]) : 0;
      const symNotional = buyNotional + sellNotional;
      if (!eligibleSet.has(symbol) && symNotional > 0) {
        unmanagedNotionalUsd += symNotional;
        unmanagedActiveSymbols++;
      }
      if (marginBudget) {
        const occupied = this.symbolOccupiedMarginUsd(symbol, marginBudget.effectiveLeverageOf, marginBudget.quoteMarginFactor);
        totalLiveOccupiedMarginUsd += occupied;
        if (!eligibleSet.has(symbol)) unmanagedOccupiedMarginUsd += occupied;
      }
    }

    let usedNotionalUsd = unmanagedNotionalUsd;
    let usedActiveSymbols = unmanagedActiveSymbols;
    let usedEnterMarginUsd = unmanagedOccupiedMarginUsd;
    let usedRetainMarginUsd = unmanagedOccupiedMarginUsd;
    let pendingNewMarginDeltaUsd = 0;
    let enterExhausted = marginBudget ? !marginBudget.allowNewPlaces : false;
    let retainExhausted = false;
    let retainNotionalExhausted = false;
    let trimmedAny = false;
    const trimmedSlotsThisSweep: QuoteSlot[] = [];

    const maxNotionalUsd = marginBudget?.globalRemainingNotionalUsd !== undefined
      ? Math.min(venueCfg.maxTotalNotionalUsd, Math.max(0, marginBudget.globalRemainingNotionalUsd))
      : venueCfg.maxTotalNotionalUsd;
    const maxSymbolsCap = marginBudget?.globalRemainingActiveSymbols !== undefined
      ? Math.min(venueCfg.maxActiveSymbols, Math.max(0, marginBudget.globalRemainingActiveSymbols))
      : venueCfg.maxActiveSymbols;

    for (const { entry, binTick, profile, levelUsd, venueWidePauseNew } of eligibleEntries) {
      if (signal.aborted || this.cancelAllEpoch !== startCancelEpoch) return;
      const buySlot = this.ensureSlot(this.slotKey(entry.symbol, 'buy'), entry.symbol, 'buy');
      const sellSlot = this.ensureSlot(this.slotKey(entry.symbol, 'sell'), entry.symbol, 'sell');
      const slotMinQty = cmp(entry.rules.catchMinQty, entry.rules.binanceMinQty) >= 0
        ? entry.rules.catchMinQty
        : entry.rules.binanceMinQty;
      const slotMinNotional = cmp(entry.rules.catchMinNotional, entry.rules.binanceMinNotional) >= 0
        ? entry.rules.catchMinNotional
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
      const existingBuyNotional = this.slotOccupiedNotionalUsd(buySlot);
      const existingSellNotional = this.slotOccupiedNotionalUsd(sellSlot);
      const existingSymNotional = existingBuyNotional + existingSellNotional;
      const cool = this.momentumCool.get(entry.symbol);
      const plannedSides = (cool && cool.buyUntil > at ? 0 : 1) + (cool && cool.sellUntil > at ? 0 : 1);
      const neededEntryNotional = levelUsd * plannedSides;

      let allowPlaceForSymbol = true;
      let existingMargin = 0;
      let symEffLev: number | null | undefined = null;
      if (venueWidePauseNew && !hasExisting) {
        this.lastBudgetStates.set(entry.symbol, 'quoting');
        continue;
      }

      const queueTrim = (reason: string): void => {
        for (const slot of [buySlot, sellSlot]) {
          if ((slot.order || slot.inFlight) && !slot.awaitingCancelTerminal) {
            if (slot.inFlight) slot.pendingCancel = true;
            else urgentCancels.push({ slot, urgent: true, reason });
            if (mode === 'live') {
              this.pendingTrimSlotKeys.add(slot.key);
              trimmedSlotsThisSweep.push(slot);
            }
            trimmedAny = true;
          }
        }
        this.lastBudgetStates.set(entry.symbol, 'budget_trimmed');
      };

      if (!hasExisting && (
        retainNotionalExhausted
        || usedActiveSymbols >= maxSymbolsCap
        || (plannedSides > 0 && usedNotionalUsd + neededEntryNotional > maxNotionalUsd + 1e-6)
      )) {
        this.lastBudgetStates.set(entry.symbol, 'budget_skipped');
        continue;
      }

      if (hasExisting) {
        const retainNotionalOk = !retainNotionalExhausted
          && usedActiveSymbols + 1 <= maxSymbolsCap
          && usedNotionalUsd + existingSymNotional <= maxNotionalUsd + 1e-6;
        if (!retainNotionalOk) {
          retainNotionalExhausted = true;
          enterExhausted = true;
          queueTrim('notional_cap_trim');
          continue;
        }
      }

      if (marginBudget) {
        symEffLev = marginBudget.effectiveLeverageOf(entry.symbol);
        existingMargin = computeSymbolQuoteMarginUsd(
          existingBuyNotional,
          existingSellNotional,
          symEffLev,
          marginBudget.quoteMarginFactor,
        );
        const plannedMargin = venueWidePauseNew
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
              if (additionalMargin > 0) enterExhausted = true;
            }
            this.lastBudgetStates.set(entry.symbol, 'quoting');
          } else {
            retainExhausted = true;
            enterExhausted = true;
            queueTrim('margin_budget_trim');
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
      if (hasExisting) {
        usedActiveSymbols += 1;
        usedNotionalUsd += existingSymNotional;
      }
      if (venueWidePauseNew) allowPlaceForSymbol = false;

      const anchor = this.anchorPriceFor(entry.symbol, binTick, entry.rules.catchTickSize);
      const targetBps = btcCrash ? profile.bps + config.btcCrashExtraBps : profile.bps;
      let plannedBuyNotional = existingBuyNotional;
      let plannedSellNotional = existingSellNotional;
      let symbolPlacedNew = false;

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
        const rawPrice = priceAtOffsetBps(anchor, signedBps, entry.rules.catchTickSize, side === 'buy' ? 'floor' : 'ceil');
        const desiredPrice = clampToPercentFilter(
          rawPrice,
          binTick.mid,
          entry.rules.catchPercentUp,
          entry.rules.catchPercentDown,
          entry.rules.catchTickSize,
          side,
        );
        if (isZero(desiredPrice)) continue;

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
          || cmp(desiredQty, entry.rules.catchMinQty) < 0
          || cmp(desiredQty, entry.rules.binanceMinQty) < 0
          || cmp(desiredQty, entry.rules.catchMaxQty) > 0
          || cmp(desiredQty, entry.rules.binanceMaxQty) > 0
          || cmp(mul(desiredQty, desiredPrice), entry.rules.catchMinNotional) < 0
          || cmp(mul(desiredQty, desiredPrice), entry.rules.binanceMinNotional) < 0;
        if (invalidQtyOrNotional) {
          if ((slot.order || slot.inFlight) && !slot.awaitingCancelTerminal) {
            if (slot.inFlight) slot.pendingCancel = true;
            else urgentCancels.push({ slot, urgent: true, reason: 'below_min_notional' });
          }
          continue;
        }
        const notional = mul(desiredQty, desiredPrice);

        if (slot.inFlight || slot.awaitingCancelTerminal) continue;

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
                tickSize: entry.rules.catchTickSize,
                urgent: true, reason: 'too_close', bookFreshnessMs: config.bookFreshnessMs,
                symbolBookFreshnessMs: config.symbolBookFreshnessMs,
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
                tickSize: entry.rules.catchTickSize,
                urgent: false, reason: 'too_far', bookFreshnessMs: config.bookFreshnessMs,
                symbolBookFreshnessMs: config.symbolBookFreshnessMs,
                shrinkTriggerBps: config.shrinkTriggerBps, btc1mCrashBps: config.btc1mCrashBps, plannedBtcCrash: btcCrash,
              });
            } else {
              lazyCancels.push({ slot, urgent: false, reason: 'too_far' });
            }
          }
          continue;
        }

        if (!allowPlaceForSymbol) continue;
        if (signal.aborted || this.cancelAllEpoch !== startCancelEpoch) return;
        const notionalNum = Number(notional);
        if (usedNotionalUsd + notionalNum > maxNotionalUsd + 1e-6) continue;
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
        usedNotionalUsd += notionalNum;
        symbolPlacedNew = true;
        if (side === 'buy') plannedBuyNotional = Math.max(plannedBuyNotional, notionalNum);
        else plannedSellNotional = Math.max(plannedSellNotional, notionalNum);
        places.push({
          slot,
          price: desiredPrice,
          qty: desiredQty,
          anchorPrice: anchor,
          targetBps,
          tickSize: entry.rules.catchTickSize,
          bookFreshnessMs: config.bookFreshnessMs,
          symbolBookFreshnessMs: config.symbolBookFreshnessMs,
          shrinkTriggerBps: config.shrinkTriggerBps,
          btc1mCrashBps: config.btc1mCrashBps,
          plannedBtcCrash: btcCrash,
        });
      }

      if (!hasExisting && symbolPlacedNew) usedActiveSymbols++;
      if (marginBudget) {
        const postPlanMargin = computeSymbolQuoteMarginUsd(plannedBuyNotional, plannedSellNotional, symEffLev, marginBudget.quoteMarginFactor);
        pendingNewMarginDeltaUsd += Math.max(0, postPlanMargin - existingMargin);
      }
    }

    if (trimmedAny && mode === 'live') this.trimBatchInProgress = true;
    try {
      if (urgentCancels.length > 0) await this.executeCancelTasks(urgentCancels, mode, signal);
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
        if (mode === 'live') try { this.onBudgetTrimSettled?.(); } catch { /* ignore */ }
      }
    }
    if (urgentModifies.length > 0 && !signal.aborted && this.cancelAllEpoch === startCancelEpoch) {
      await this.executeModifyTasks(urgentModifies, signal);
    }
    if (signal.aborted || this.cancelAllEpoch !== startCancelEpoch) return;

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

  async reconcileStuckSlots(venueOpenMap: ReadonlyMap<string, VenueOpenOrderSummary>, signal: AbortSignal): Promise<void> {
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
        const queried = await this.adapter.queryOrder(ord.symbol, ord.clientOrderId, { signal, orderId: ord.exchangeOrderId });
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
      this.onHaltRequired?.(`${this.venue.toUpperCase()} 撤单 ${order.clientOrderId} 未取得终态，请核对原单`);
    }
    return false;
  }

  private matchesCatch(report: VenueOpenOrderSummary | VenueOrderReport, local: WickOrderRecord | null, mode: WickMode): boolean {
    try { assertWickReport(report, local, this.venue, 'catch', mode); return true; }
    catch { this.onHaltRequired?.(`${this.venue.toUpperCase()} 接针原单 ${local?.clientOrderId ?? report.clientOrderId} 回报身份不符，请核对`); return false; }
  }

  observeOpenOrder(open: VenueOpenOrderSummary, original: WickOrderRecord): WickOrderRecord {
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

  observeCatchReport(
    report: VenueOrderReport,
    mode: WickMode,
    receivedAt: number,
    modifyMeta?: { authoritativePrice?: boolean; anchorPrice?: string; targetBps?: number },
  ): boolean {
    const slotKey = this.orderToSlot.get(report.clientOrderId);
    const existing = this.store.getOrder(report.clientOrderId);
    if (!this.matchesCatch(report, existing, mode)) return false;
    const original: WickOrderRecord = existing ?? {
      clientOrderId: report.clientOrderId,
      exchangeOrderId: report.orderId,
      venue: this.venue,
      symbol: report.symbol,
      mode,
      role: 'catch',
      tier: 1,
      side: report.side,
      price: report.price ?? '0',
      qty: report.quantity,
      filledQty: '0',
      accountedQty: '0',
      avgPrice: null,
      feeUsd: report.feeUsd ?? null,
      anchorPrice: report.price ?? '0',
      targetBps: 0,
      status: 'new',
      orderType: 'GTX',
      positionId: null,
      createdAt: receivedAt,
      updatedAt: receivedAt,
      closedAt: null,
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
        feeUsd: report.feeUsd ?? original.feeUsd ?? null,
        reportAt: report.updateTime,
        statusAt: report.updateTime,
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
          if (slot.cancelOrderId === report.clientOrderId && slot.cancelStartedAt !== null) {
            if (merged.status === 'canceled' || merged.status === 'expired') {
              this.store.insertTelemetry({
                at: receivedAt, venue: this.venue, mode, kind: 'cancel', symbol: report.symbol,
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
          slot.pendingCancel = false;
          slot.cancelChecks = 0;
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
    report: VenueOrderReport,
    mode: WickMode,
    receivedAt = this.now(),
    modifyMeta?: { authoritativePrice?: boolean; anchorPrice?: string; targetBps?: number },
  ): void {
    if (this.observeCatchReport(report, mode, receivedAt, modifyMeta) && !isZero(report.filledQuantity)) {
      this.onFill({
        venue: this.venue,
        clientOrderId: report.clientOrderId,
        exchangeOrderId: report.orderId || null,
        symbol: report.symbol,
        side: report.side,
        filledQty: report.filledQuantity,
        quantity: report.quantity,
        avgPrice: report.averagePrice,
        feeUsd: report.feeUsd ?? null,
        reportAt: report.updateTime,
        status: report.status,
        tradeTime: report.tradeTime ?? report.updateTime ?? receivedAt,
        receivedAt,
        mode,
      });
    }
  }

  /**
   * Round-robin EMA basis refresh using WS book cache or fallback REST depth.
   * Day-1 shadow fidelity fix: NEVER executes virtual shadow fills from REST depth!
   */
  async pollBasis(
    universe: readonly UniverseSymbolEntry[],
    signal: AbortSignal,
    config?: WickConfig,
    universeScannedAt = 0,
  ): Promise<void> {
    const venueUniverse = universe.filter(u => u.venue === this.venue);
    if (venueUniverse.length === 0) return;
    const count = Math.min(BASIS_POLL_BATCH_SIZE, venueUniverse.length);
    const batch: UniverseSymbolEntry[] = [];
    const seen = new Set<string>();
    const paused = venueUniverse.filter(u => (config ? this.isBasisPaused(u, config, universeScannedAt) : u.basisPaused));
    const pausedQuota = paused.length > 0 ? Math.min(paused.length, Math.max(1, count - 2)) : 0;
    for (let i = 0; i < pausedQuota; i++) {
      const entry = paused[(this.pausedBasisCursor++) % paused.length]!;
      if (!seen.has(entry.symbol)) { seen.add(entry.symbol); batch.push(entry); }
    }
    for (let tried = 0; batch.length < count && tried < venueUniverse.length; tried++) {
      const entry = venueUniverse[(this.basisCursor++) % venueUniverse.length]!;
      if (!seen.has(entry.symbol)) { seen.add(entry.symbol); batch.push(entry); }
    }
    for (const entry of batch) {
      if (signal.aborted) return;
      const binTick = config
        ? this.feed.getFreshBook(entry.symbol, config.bookFreshnessMs, config.symbolBookFreshnessMs)
        : this.feed.getBook(entry.symbol);
      if (!binTick) continue;

      const wsBook = this.getVenueBook?.(entry.symbol, VENUE_WS_BOOK_FRESHNESS_MS);
      if (wsBook) {
        const at = this.now();
        const lastSample = this.lastEmaSampleAt.get(entry.symbol);
        if (lastSample === undefined || at < lastSample || at - lastSample >= EMA_SAMPLE_MIN_INTERVAL_MS) {
          this.observeVenueMid(entry.symbol, wsBook.mid, binTick.mid);
        }
        continue;
      }

      try {
        const depth = await this.adapter.depth(entry.symbol, 5, { signal });
        if (!depth.bids.length || !depth.asks.length) continue;
        const venueMid = midDecimal(depth.bids[0]![0], depth.asks[0]![0]);
        this.observeVenueMid(entry.symbol, venueMid, binTick.mid);
      } catch { /* ignore transient depth probe error */ }
    }
  }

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

  async cancelAll(mode: WickMode, signal: AbortSignal, options?: { repeatCooldownMs?: number }): Promise<{ attempted: number; failed: number }> {
    this.cancelAllEpoch++;
    this.lastBudgetStates.clear();
    this.pendingTrimSlotKeys.clear();
    for (const s of this.slots.values()) {
      if (s.inFlight || s.order !== null) s.pendingCancel = true;
    }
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
    if (usedAllOpen.length > 0 && !signal.aborted) {
      await this.settleAllOpenCanceledSlots(usedAllOpen, signal);
    }
    const failed = [...this.slots.values()].filter(s => s.order !== null).length;
    return { attempted: activeSlots.length, failed };
  }

  private async settleAllOpenCanceledSlots(slots: readonly QuoteSlot[], signal: AbortSignal): Promise<void> {
    const remaining = () => slots.filter(s => s.order !== null && s.order.mode === 'live' && !s.inFlight);
    if (remaining().length === 0) return;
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
      const queried = await this.adapter.queryOrder(ord.symbol, ord.clientOrderId, { signal, orderId: ord.exchangeOrderId }).catch(() => null);
      if (queried && this.matchesCatch(queried, this.store.getOrder(ord.clientOrderId) ?? ord, 'live')) {
        this.handleOrderUpdate(queried, 'live', this.now());
      }
      if (slot.order?.clientOrderId === ord.clientOrderId) {
        slot.lastCancelAttemptAt = this.now();
      }
    });
  }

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
      total += this.slotOccupiedNotionalUsd(s);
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
        venue: this.venue,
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
        key, symbol, side, tier: 1, order: null, inFlight: false, inFlightNotionalUsd: 0, awaitingCancelTerminal: false,
        pendingCancel: false, opToken: 0, cancelChecks: 0, cancelStartedAt: null, cancelOrderId: null, cancelUrgent: false,
        lastCancelAttemptAt: 0, lastActionAt: 0, commonQtyStep: null, minQty: null, minNotional: null,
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
    if (!freshTick) throw new CatchVenueOrderError(this.venue, 'not-sent', `发送前 ${slot.symbol} Binance 盘口已过期`);
    const nowAt = this.now();
    const cool = this.momentumCool.get(slot.symbol);
    const sideCoolUntil = slot.side === 'buy' ? (cool?.buyUntil ?? 0) : (cool?.sellUntil ?? 0);
    if (sideCoolUntil > nowAt) throw new CatchVenueOrderError(this.venue, 'not-sent', `发送前 ${slot.symbol} 触发同侧动量冷却`);
    if (!plannedBtcCrash && this.feed.getMomentum('BTCUSDT').range60sBps >= btc1mCrashBps) {
      throw new CatchVenueOrderError(this.venue, 'not-sent', `发送前 ${slot.symbol} 触发 BTC 急跌保护`);
    }
    const anchor = this.anchorPriceFor(slot.symbol, freshTick, tickSize);
    const anchorDistBps = this.orderDistanceBps(price, anchor, slot.side);
    const bareDistBps = this.orderDistanceBps(price, freshTick.mid, slot.side);
    if (anchorDistBps < targetBps - shrinkTriggerBps || bareDistBps < MIN_BARE_BOOK_SAFE_BPS) {
      throw new CatchVenueOrderError(this.venue, 'not-sent', `发送前 ${slot.symbol} 委托价已偏离安全距离`);
    }
  }

  private canModifyOrderPriceOnly(
    order: WickOrderRecord,
    desiredPrice: string,
    levelUsd: number,
    maxSymbolSideUsd: number,
    rules: UniverseSymbolEntry['rules'],
  ): boolean {
    if (this.adapter.supportsInPlaceModify !== true || !this.adapter.modifyLimit) return false;
    if (order.mode !== 'live' || order.status !== 'new' || !isZero(order.filledQty)) return false;
    if (cmp(desiredPrice, order.price) === 0) return false;
    const newNotionalStr = mul(order.qty, desiredPrice);
    if (cmp(newNotionalStr, rules.catchMinNotional) < 0 || cmp(newNotionalStr, rules.binanceMinNotional) < 0) return false;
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
      if (mode === 'live' && coversAllLive && !recentlyAllCanceled && this.adapter.cancelAllOpenOrders && this.canCancelAllOnSymbol(symbol)) {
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
    if (ready.length < 2 || !this.adapter.cancelAllOpenOrders) return Promise.resolve(false);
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
        await this.adapter.cancelAllOpenOrders!(symbol, {
          signal,
          beforeSend: () => {
            this.assertCredentialsIntact?.();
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
      if (slot.inFlight) { slot.pendingCancel = true; continue; }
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
              detail: { urgent: task.urgent, reason: task.reason ?? (task.urgent ? 'urgent' : 'reprice'), orderAgeMs: Math.max(0, startedAt - order.createdAt) },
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
          afterCommit.push(() => { slot.pendingCancel = false; slot.cancelChecks = 0; });
          continue;
        }
        const clientOrderId = makeCatchClientOrderId(this.venue, 'catch', slot.tier, at);
        const record: WickOrderRecord = {
          clientOrderId,
          exchangeOrderId: null,
          venue: this.venue,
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
          feeUsd: null,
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
    if (mode !== 'live' || !this.adapter.placeBatchLimit || tasks.length < 2) {
      await runBounded(tasks, mode === 'live' ? QUOTER_CONCURRENCY : 1, async task => {
        if (signal.aborted || this.cancelAllEpoch !== startCancelEpoch) return;
        await this.placeSlot(task, mode, signal);
      });
      return;
    }
    const cap = Math.max(1, this.adapter.maxBatchOrders);
    let batches: PendingPlaceTask[][];
    if (this.venue === 'bitget') {
      // Bitget 每个 HTTP 请求只能包含一个标的。每批独立核验和落库，不预记后续未发的订单。
      const bySymbol = new Map<string, PendingPlaceTask[]>();
      for (const task of tasks) {
        const group = bySymbol.get(task.slot.symbol);
        if (group) group.push(task);
        else bySymbol.set(task.slot.symbol, [task]);
      }
      batches = [...bySymbol.values()].flatMap(group => chunkArray(group, cap));
    } else {
      batches = chunkArray(tasks, cap);
    }
    // 分组前每 cap 笔占一个并发名额，拆开后保持该上限。
    await runBounded(batches, Math.min(QUOTER_CONCURRENCY, Math.ceil(tasks.length / cap)), async batch => {
      if (signal.aborted || this.cancelAllEpoch !== startCancelEpoch) return;
      if (batch.length === 1) await this.placeSlot(batch[0]!, 'live', signal);
      else await this.placeBatchSlots(batch, signal, startCancelEpoch);
    });
  }

  private async executeModifyTasks(tasks: readonly PendingModifyTask[], signal: AbortSignal): Promise<void> {
    const startCancelEpoch = this.cancelAllEpoch;
    if (this.adapter.supportsInPlaceModify !== true || (!this.adapter.modifyLimit && !this.adapter.modifyBatchLimit)) {
      const urgentCancels = tasks.filter(t => t.urgent).map(t => ({ slot: t.slot, urgent: true, reason: 'too_close_no_modify' }));
      if (urgentCancels.length > 0) await this.executeCancelTasks(urgentCancels, 'live', signal);
      return;
    }
    if (!this.adapter.modifyBatchLimit || tasks.length < 2) {
      await runBounded(tasks, QUOTER_CONCURRENCY, async task => {
        if (signal.aborted || this.cancelAllEpoch !== startCancelEpoch) return;
        await this.modifySlot(task, signal, startCancelEpoch);
      });
      return;
    }
    const batches = chunkArray(tasks, this.adapter.maxBatchOrders);
    await runBounded(batches, QUOTER_CONCURRENCY, async batch => {
      if (signal.aborted || this.cancelAllEpoch !== startCancelEpoch) return;
      if (batch.length === 1 && this.adapter.modifyLimit) await this.modifySlot(batch[0]!, signal, startCancelEpoch);
      else await this.modifyBatchSlots(batch, signal, startCancelEpoch);
    });
  }

  private placeBatchSlots(batch: readonly PendingPlaceTask[], signal: AbortSignal, startCancelEpoch: number): Promise<void> {
    const claimed: { task: PendingPlaceTask; token: number; record: WickOrderRecord; request: VenueLimitOrderRequest }[] = [];
    const at = this.now();
    for (const task of batch) {
      const slot = task.slot;
      if (slot.inFlight || slot.order || slot.awaitingCancelTerminal) continue;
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
      const clientOrderId = makeCatchClientOrderId(this.venue, 'catch', slot.tier, at);
      const record: WickOrderRecord = {
        clientOrderId,
        exchangeOrderId: null,
        venue: this.venue,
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
        feeUsd: null,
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
        const results: VenueBatchOrderResult[] = await this.adapter.placeBatchLimit!(
          claimed.map(c => c.request),
          {
            signal,
            beforeSend: () => {
              this.assertCredentialsIntact?.();
              if (signal.aborted || this.cancelAllEpoch !== startCancelEpoch) {
                throw new Error('批量接针挂单发送前已停止或触发全撤');
              }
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
            this.handlePlacedOrderError(
              slot, token, record,
              res ? res.error : new CatchVenueOrderError(this.venue, 'uncertain', '批量下单单条缺失'),
              persisted, at, doneAt,
            );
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
    if (error instanceof CatchVenueOrderError && error.kind === 'rejected' && !observed?.exchangeOrderId) {
      if (persisted) {
        const merged = mergeOrderMonotonic(observed, { ...record, status: 'rejected', updatedAt: errAt, closedAt: errAt });
        this.store.upsertOrder(merged);
      }
      if (slot.opToken === token) {
        slot.order = null;
        slot.awaitingCancelTerminal = false;
        this.orderToSlot.delete(record.clientOrderId);
      }
      if (error.isPostOnlyReject) {
        this.store.insertTelemetry({
          at: errAt, venue: this.venue, mode: 'live', kind: 'gtx_reject', symbol: slot.symbol,
          wsDelayMs: null, prepMs: null, roundTripMs: errAt - startedAt, expectedSlipBps: null, actualSlipBps: null,
          note: `${this.venue.toUpperCase()} Post-Only 拒单 (${slot.side})`,
        });
      } else if (error.isInsufficientMargin) {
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
    if (this.adapter.supportsInPlaceModify !== true || !this.adapter.modifyLimit) {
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
      const res = await this.adapter.modifyLimit!(
        {
          clientOrderId: order.clientOrderId,
          orderId: order.exchangeOrderId,
          symbol: order.symbol,
          side: order.side,
          price: task.price,
          quantity: order.qty,
        },
        {
          signal,
          urgent: task.urgent,
          beforeSend: () => {
            this.assertCredentialsIntact?.();
            if (
              signal.aborted
              || this.cancelAllEpoch !== startCancelEpoch
              || slot.pendingCancel
              || slot.awaitingCancelTerminal
              || slot.order?.clientOrderId !== order.clientOrderId
              || !isZero(slot.order.filledQty)
            ) {
              throw new CatchVenueOrderError(this.venue, 'not-sent', '改单发送前原单状态已变化');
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
        const queried = await this.adapter.queryOrder(order.symbol, order.clientOrderId, { signal, orderId: order.exchangeOrderId }).catch(() => null);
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
    const claimed: { task: PendingModifyTask; order: WickOrderRecord; token: number; request: VenueModifyOrderRequest }[] = [];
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
          orderId: order.exchangeOrderId,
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
      const skippedCancelPromise = skippedUrgent.length > 0
        ? runBounded(skippedUrgent, QUOTER_CONCURRENCY, async task => {
            await this.cancelSlot(task.slot.key, 'live', signal, true, 'too_close_precheck_fallback');
          })
        : null;
      const fallbackCancels = new Set<string>();
      try {
        const results = await this.adapter.modifyBatchLimit!(
          claimed.map(c => c.request),
          {
            signal,
            urgent,
            beforeSend: () => {
              this.assertCredentialsIntact?.();
              if (signal.aborted || this.cancelAllEpoch !== startCancelEpoch) {
                throw new CatchVenueOrderError(this.venue, 'not-sent', '批量改单发送前已停止或触发全撤');
              }
              for (const { task, order } of claimed) {
                const slot = task.slot;
                if (slot.pendingCancel || slot.awaitingCancelTerminal || slot.order?.clientOrderId !== order.clientOrderId || !isZero(slot.order.filledQty)) {
                  throw new CatchVenueOrderError(this.venue, 'not-sent', `批量改单发送前槽位 ${slot.key} 状态已变化`);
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
          } else if (res && !res.ok && res.missing) {
            const queried = await this.adapter.queryOrder(order.symbol, order.clientOrderId, { signal, orderId: order.exchangeOrderId }).catch(() => null);
            if (queried && this.matchesCatch(queried, this.store.getOrder(order.clientOrderId) ?? order, 'live')) {
              this.handleOrderUpdate(queried, 'live', doneAt);
            }
            if (slot.order?.clientOrderId === order.clientOrderId) {
              if (task.urgent) fallbackCancels.add(slot.key);
              else slot.awaitingCancelTerminal = true;
            }
          } else {
            const needCancel = await this.handleModifyFailure(
              task, order,
              res ? res.error : new CatchVenueOrderError(this.venue, 'uncertain', '批量改单单条缺失'),
              startedAt, doneAt, signal,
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
    if (error instanceof CatchVenueOrderError && error.isPostOnlyReject) {
      this.store.insertTelemetry({
        at: errAt, venue: this.venue, mode: 'live', kind: 'gtx_reject', symbol: slot.symbol,
        wsDelayMs: null, prepMs: null, roundTripMs: errAt - startedAt, expectedSlipBps: null, actualSlipBps: null,
        note: `改单 Post-Only 拒单 (${slot.side})`,
      });
    }
    if (task.urgent) return slot.order?.clientOrderId === order.clientOrderId;
    if ((error instanceof VenueError && error.kind === 'not-sent') || (error instanceof CatchVenueOrderError && error.kind === 'rejected')) {
      slot.lastActionAt = errAt;
      return false;
    }
    const queried = await this.adapter.queryOrder(order.symbol, order.clientOrderId, { signal, orderId: order.exchangeOrderId }).catch(() => null);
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
    if (slot.order?.clientOrderId === order.clientOrderId) slot.awaitingCancelTerminal = true;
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
    if (side === 'sell') return refPriceNum <= 0 ? 0 : ((ordPriceNum - refPriceNum) / refPriceNum) * 10_000;
    return ordPriceNum <= 0 ? 0 : ((refPriceNum - ordPriceNum) / ordPriceNum) * 10_000;
  }

  private canSpendRefresh(limitPerMin: number, at: number): boolean {
    while (this.refreshStamps.length && this.refreshStamps[0]! <= at - 60_000) this.refreshStamps.shift();
    if (this.refreshStamps.length >= limitPerMin) return false;
    this.refreshStamps.push(at);
    return true;
  }

  private rejectShadowCrossedGtx(slot: QuoteSlot, price: string, at: number): boolean {
    const venueBook = this.getVenueBook?.(slot.symbol, VENUE_WS_BOOK_FRESHNESS_MS);
    if (!venueBook) return false;
    const crosses = slot.side === 'buy' ? cmp(price, venueBook.ask) >= 0 : cmp(price, venueBook.bid) <= 0;
    if (!crosses) return false;
    const lastLog = this.lastShadowRejectLogAt.get(slot.key);
    if (lastLog === undefined || at < lastLog || at - lastLog >= SHADOW_GTX_REJECT_LOG_INTERVAL_MS) {
      this.lastShadowRejectLogAt.set(slot.key, at);
      this.store.insertTelemetry({
        at, venue: this.venue, mode: 'shadow', kind: 'gtx_reject', symbol: slot.symbol,
        wsDelayMs: null, prepMs: null, roundTripMs: 0, expectedSlipBps: null, actualSlipBps: null,
        note: `影子 GTX 保护拒单 (${slot.side} @ ${price}, ${this.venue.toUpperCase()} ${venueBook.bid}/${venueBook.ask})`,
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
      detail: { catchBid: venueBook.bid, catchAsk: venueBook.ask },
    });
    return true;
  }

  private tryFillShadowSlot(
    slot: QuoteSlot,
    fillPrice: string,
    tradeTime: number,
    at: number,
    availableQty: string,
    trigger: {
      tradeId: string | null;
      tradePrice: string;
      tradeQty: string;
      tradeNotionalUsd: number;
      isBuyerMaker: boolean | null;
    },
  ): boolean {
    const order = slot.order;
    if (!order || order.mode !== 'shadow' || slot.inFlight || slot.awaitingCancelTerminal || slot.pendingCancel || isTerminalOrderStatus(order.status)) {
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
    const fillQty = slot.commonQtyStep && !isZero(slot.commonQtyStep) ? floorToStep(rawFill, slot.commonQtyStep) : rawFill;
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
    const venueBook = this.getVenueBook?.(order.symbol, VENUE_WS_BOOK_FRESHNESS_MS);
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
        trigger: 'trade',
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
        catchBid: venueBook?.bid ?? null,
        catchAsk: venueBook?.ask ?? null,
        catchBidQty: venueBook?.bidQty ?? null,
        catchAskQty: venueBook?.askQty ?? null,
        tradeId: trigger.tradeId,
        tradePrice: trigger.tradePrice,
        tradeQty: trigger.tradeQty,
        tradeNotionalUsd: trigger.tradeNotionalUsd,
        isBuyerMaker: trigger.isBuyerMaker,
      },
    });
    this.onFill({
      venue: this.venue,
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
    const clientOrderId = makeCatchClientOrderId(this.venue, 'catch', slot.tier, at);
    const record: WickOrderRecord = {
      clientOrderId,
      exchangeOrderId: null,
      venue: this.venue,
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
      feeUsd: null,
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

      const report = await this.adapter.placeLimit(
        {
          clientOrderId,
          symbol: slot.symbol,
          side: slot.side,
          timeInForce: 'GTX',
          reduceOnly: false,
          price,
          quantity: qty,
        },
        {
          signal,
          beforeSend: () => {
            this.assertCredentialsIntact?.();
            if (signal.aborted || slot.order || slot.awaitingCancelTerminal || slot.pendingCancel || this.cancelAllEpoch !== startCancelEpoch) {
              throw new CatchVenueOrderError(this.venue, 'not-sent', '接针挂单在发送前已停止或原单待核对');
            }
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
      if (!this.matchesCatch(report, currentDb ?? record, mode)) throw new Error(`${this.venue.toUpperCase()} 接针回报与原委托不符`);
      this.handleOrderUpdate(report, mode, doneAt);
      slot.lastActionAt = doneAt;
    } catch (error) {
      this.handlePlacedOrderError(slot, token, record, error, persisted, at, this.now());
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
    return this.trackOp(this.cancelSlotInner(slot, order, token, mode, signal, urgent, reason), mode === 'live');
  }

  private async cancelSlotInner(
    slot: QuoteSlot,
    order: WickOrderRecord,
    token: number,
    _mode: WickMode,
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
          detail: { urgent, reason: reason ?? (urgent ? 'urgent' : 'reprice'), orderAgeMs: Math.max(0, startedAt - order.createdAt) },
        });
        return true;
      }

      const res = await this.adapter.cancelOrder(
        order.symbol,
        order.clientOrderId,
        {
          signal,
          orderId: order.exchangeOrderId,
          urgent,
          beforeSend: () => {
            this.assertCredentialsIntact?.();
            const cur = this.store.getOrder(order.clientOrderId) ?? order;
            if (cur.statusAt == null && !isTerminalOrderStatus(cur.status) && cur.status !== 'unknown') {
              this.store.upsertOrder({ ...cur, status: 'canceling', statusAt: null, updatedAt: this.now() });
            }
          },
        },
      );
      const doneAt = this.now();
      const report = 'missing' in res
        ? await this.adapter.queryOrder(order.symbol, order.clientOrderId, { signal, orderId: order.exchangeOrderId })
        : res;
      if (report && this.matchesCatch(report, this.store.getOrder(order.clientOrderId) ?? order, 'live')) {
        this.handleOrderUpdate(report, 'live', doneAt);
      }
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
            at: doneAt, venue: this.venue, mode: orderMode, kind: 'cancel', symbol: order.symbol,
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
              at: nowAt, venue: this.venue, mode: order.mode, kind: 'cancel', symbol: order.symbol,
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
