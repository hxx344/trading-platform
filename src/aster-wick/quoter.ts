// Bilateral far-out GTX ladder quoter with EMA basis smoothing, monotonic HTTP/WS order merging,
// strict Phase A->B cancel discipline, hysteresis re-quoting, momentum circuit breaker, and shadow book matching.
import { randomBytes } from 'node:crypto';
import { POST_ONLY_REJECT_CODE } from '../aster/client.ts';
import { AsterOrderError, type AsterDepth, type LimitOrderReport, type LimitOrderRequest, type OpenOrderSummary } from '../aster/trading.ts';
import { cmp, isZero, mul } from '../decimal.ts';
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

const TERMINAL_ORDER_STATES = new Set<WickOrderRecord['status']>(['filled', 'canceled', 'expired', 'rejected']);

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
): WickOrderRecord {
  const eventAt = incoming.statusAt === undefined ? incoming.reportAt ?? null : incoming.statusAt;
  if (!existing) return { ...incoming, accountedQty: incoming.accountedQty ?? '0', statusAt: eventAt };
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
    if (growth > 0 || existing.exchangeOrderId === null || existing.mode === 'shadow' || !terminal || status === incoming.status) {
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
  return {
    ...existing,
    exchangeOrderId: incoming.exchangeOrderId || existing.exchangeOrderId,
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
    ...current, exchangeOrderId: open.orderId, filledQty: open.filledQuantity, avgPrice: null, reportAt: null,
    statusAt: open.updateTime ?? null, status: open.status, updatedAt: at, closedAt: null,
  });
  if (current.status !== merged.status || current.statusAt !== merged.statusAt || current.closedAt !== merged.closedAt ||
      current.needsStatusCheck !== merged.needsStatusCheck || current.exchangeOrderId !== merged.exchangeOrderId ||
      cmp(current.filledQty, merged.filledQty) !== 0) store.upsertOrder(merged);
  return merged;
}

export interface QuoterAsterApi {
  placeLimit(accountId: string, request: LimitOrderRequest, options: { signal: AbortSignal; beforeSend: () => void }): Promise<LimitOrderReport>;
  cancelOrder(accountId: string, symbol: string, clientOrderId: string, options: { signal: AbortSignal; beforeSend: () => void }): Promise<{ missing: true } | LimitOrderReport>;
  queryOrder(accountId: string, symbol: string, clientOrderId: string, options: { signal: AbortSignal }): Promise<LimitOrderReport | null>;
  depth(symbol: string, limit: number, options: { signal: AbortSignal }): Promise<AsterDepth>;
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
  now?: () => number;
}

interface QuoteSlot {
  key: string;
  symbol: string;
  side: 'buy' | 'sell';
  tier: 1 | 2 | 3;
  order: WickOrderRecord | null;
  /** True while Phase A cancel or Phase B place HTTP call is in flight (never cleared by WS callback). */
  inFlight: boolean;
  /** True once a cancel or unknown place awaits confirmed terminal state before Phase B replacement. */
  awaitingCancelTerminal: boolean;
  /** True if a cancel was requested while a place HTTP call was still in flight (Round-2 P0-1). */
  pendingCancel: boolean;
  /** Monotonic token incremented per order creation to prevent stale HTTP replies resurrecting closed slots. */
  opToken: number;
  /** Failed attempts to prove the outstanding cancel reached a terminal state. */
  cancelChecks: number;
  lastActionAt: number;
}

export interface QuoteSlotSummary {
  symbol: string;
  side: 'buy' | 'sell';
  tier: 1 | 2 | 3;
  clientOrderId: string | null;
  price: string | null;
  qty: string | null;
  targetBps: number | null;
  liveDistanceBps: number | null;
  status: string;
}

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
  private readonly now: () => number;

  private readonly slots = new Map<string, QuoteSlot>();
  private readonly orderToSlot = new Map<string, string>();
  private readonly emaBasis = new Map<string, number>();
  private readonly lastEmaSampleAt = new Map<string, number>();
  private readonly basisSamples = new Map<string, { at: number; rawBps: number; absBps: number }[]>();
  /** Latches dynamic basis pause per scan epoch (`symbol -> scannedAt`) so expiry fails closed until calm hysteresis confirms. */
  private readonly dynamicBasisPaused = new Map<string, number>();
  private readonly lastShadowRejectLogAt = new Map<string, number>();
  private readonly momentumCool = new Map<string, { buyUntil: number; sellUntil: number }>();
  private readonly refreshStamps: number[] = [];
  private readonly inFlightOps = new Set<Promise<unknown>>();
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
    this.now = deps.now ?? Date.now;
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
    for (const side of ['buy', 'sell'] as const) {
      for (const tier of [1, 2, 3] as const) {
        const slot = this.slots.get(this.slotKey(tick.symbol, side, tier));
        if (!slot?.order || slot.order.mode !== 'shadow') continue;
        const hit = side === 'buy'
          ? cmp(tick.ask, slot.order.price) <= 0
          : cmp(tick.bid, slot.order.price) >= 0;
        if (!hit) continue;
        this.tryFillShadowSlot(slot, slot.order.price, tick.eventTime || at, at, {
          source: 'bookTicker',
          asterBid: tick.bid,
          asterAsk: tick.ask,
          asterBidQty: tick.bidQty ?? null,
          asterAskQty: tick.askQty ?? null,
        });
      }
    }
  }

  /**
   * Handle an Aster public `@aggTrade` frame for shadow mode only (NEVER updates emaBasis and NEVER touches live orders).
   * Buy resting limit order fills if trade price < order price, or == order price when buyer was maker (m !== false).
   * Sell resting limit order fills if trade price > order price, or == order price when buyer was taker (m !== true).
   */
  handleAsterAggTrade(trade: AsterAggTrade, mode: WickMode, allowShadowFill: boolean): void {
    if (mode !== 'shadow' || !allowShadowFill) return;
    const at = this.now();
    for (const side of ['buy', 'sell'] as const) {
      for (const tier of [1, 2, 3] as const) {
        const slot = this.slots.get(this.slotKey(trade.symbol, side, tier));
        if (!slot?.order || slot.order.mode !== 'shadow') continue;
        const priceCmp = cmp(trade.price, slot.order.price);
        const hit = side === 'buy'
          ? priceCmp < 0 || (priceCmp === 0 && trade.isBuyerMaker !== false)
          : priceCmp > 0 || (priceCmp === 0 && trade.isBuyerMaker !== true);
        if (!hit) continue;
        this.tryFillShadowSlot(slot, slot.order.price, trade.tradeTime || at, at, {
          source: 'aggTrade',
          aggTradeId: trade.aggTradeId,
          tradePrice: trade.price,
          tradeQty: trade.qty,
          tradeNotionalUsd: Number(mul(trade.price, trade.qty)),
          isBuyerMaker: trade.isBuyerMaker,
        });
      }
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
      void this.cancelSlot(this.slotKey(tick.symbol, 'buy', 1), mode, signal, true, 'momentum_down').catch(() => undefined);
    }

    // Upward momentum threatens SELL catch orders (tier 1)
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
      void this.cancelSlot(this.slotKey(tick.symbol, 'sell', 1), mode, signal, true, 'momentum_up').catch(() => undefined);
    }

    // Consistent anchor basis metric (P1-3): prevent false-positive cancel storms on high-basis coins,
    // while still pulling immediately if bare book approaches within MIN_BARE_BOOK_SAFE_BPS.
    const basis = this.emaBasis.get(tick.symbol) ?? 0;
    const anchorNum = Number(tick.mid) * (1 + basis / 10_000);
    const anchorRef = Number.isFinite(anchorNum) && anchorNum > 0 ? anchorNum.toFixed(10).replace(/\.?0+$/, '') : tick.mid;

    for (const side of ['buy', 'sell'] as const) {
      for (const tier of [1, 2, 3] as const) {
        const slot = this.slots.get(this.slotKey(tick.symbol, side, tier));
        if (!slot?.order || slot.inFlight || slot.awaitingCancelTerminal) continue;
        const anchorDistBps = this.orderDistanceBps(slot.order.price, anchorRef, side);
        const bareDistBps = this.orderDistanceBps(slot.order.price, tick.mid, side);
        if (anchorDistBps < slot.order.targetBps - config.shrinkTriggerBps || bareDistBps < MIN_BARE_BOOK_SAFE_BPS) {
          void this.cancelSlot(slot.key, mode, signal, true, 'shrink_guard').catch(() => undefined);
        }
      }
    }
  }

  /** Reconcile all desired catch quote slots against active universe, risk caps, and hysteresis. */
  async reconcileAll(params: {
    universe: readonly UniverseSymbolEntry[];
    universeScannedAt?: number;
    config: WickConfig;
    mode: WickMode;
    canOpenNew: boolean;
    blockedSymbols: ReadonlySet<string>;
    signal: AbortSignal;
  }): Promise<void> {
    const { universe, universeScannedAt = 0, config, mode, canOpenNew, blockedSymbols, signal } = params;
    const startCancelEpoch = this.cancelAllEpoch;
    const at = this.now();
    const activeBySymbol = new Map(universe.map(u => [u.symbol, u]));
    const btcMom = this.feed.getMomentum('BTCUSDT');
    const btcCrash = btcMom.range60sBps >= config.btc1mCrashBps;

    // 1. Cancel slots whose symbol left universe, is blocked, or quoting paused
    for (const slot of this.slots.values()) {
      if (!slot.order || slot.inFlight || slot.awaitingCancelTerminal) continue;
      const entry = activeBySymbol.get(slot.symbol);
      const basisPaused = entry ? this.isBasisPaused(entry, config, universeScannedAt) : false;
      if (!canOpenNew || !entry || blockedSymbols.has(slot.symbol) || basisPaused || entry.fundingPaused) {
        await this.cancelSlot(slot.key, mode, signal, true, 'inactive_or_blocked');
      }
    }
    if (!canOpenNew || signal.aborted || this.cancelAllEpoch !== startCancelEpoch) return;

    // 2. Reconcile each active universe symbol
    for (const entry of universe) {
      if (signal.aborted || this.cancelAllEpoch !== startCancelEpoch) return;
      if (blockedSymbols.has(entry.symbol) || this.isBasisPaused(entry, config, universeScannedAt) || entry.fundingPaused) continue;
      const binTick = this.feed.getFreshBook(entry.symbol, config.bookFreshnessMs, config.symbolBookFreshnessMs);
      if (!binTick) {
        await this.cancelSymbol(entry.symbol, mode, signal);
        continue;
      }

      const profile = entry.tier === 'A' ? config.tierA : entry.tier === 'B' ? config.tierB : config.tierC;
      const anchor = this.anchorPriceFor(entry.symbol, binTick, entry.rules.asterTickSize);
      const cool = this.momentumCool.get(entry.symbol);

      for (const side of ['buy', 'sell'] as const) {
        let sideNotionalAccum = 0;
        for (const tierIdx of [0, 1, 2] as const) {
          const tier = (tierIdx + 1) as 1 | 2 | 3;
          const level = profile.levels[tierIdx]!;
          const key = this.slotKey(entry.symbol, side, tier);
          const slot = this.ensureSlot(key, entry.symbol, side, tier);
          const existingOrderNotional = (): number => (slot.order ? Number(mul(slot.order.qty, slot.order.price)) : 0);

          const tier1Cooling = tier === 1 && cool !== undefined && (side === 'buy' ? cool.buyUntil > at : cool.sellUntil > at);
          if (tier1Cooling) {
            if ((slot.order || slot.inFlight) && !slot.awaitingCancelTerminal) {
              await this.cancelSlot(key, mode, signal, true, 'momentum_cooling');
            }
            sideNotionalAccum += existingOrderNotional();
            continue;
          }

          const remainingCap = profile.maxSymbolSideUsd - sideNotionalAccum;
          const levelUsd = Math.min(level.notionalUsd, remainingCap);
          if (levelUsd <= 0) {
            if ((slot.order || slot.inFlight) && !slot.awaitingCancelTerminal) {
              await this.cancelSlot(key, mode, signal, true, level.notionalUsd <= 0 ? 'tier_disabled' : 'cap_exceeded');
            }
            sideNotionalAccum += existingOrderNotional();
            continue;
          }

          const targetBps = tier === 1 && btcCrash ? level.bps + config.btcCrashExtraBps : level.bps;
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
          if (isZero(desiredPrice)) {
            sideNotionalAccum += existingOrderNotional();
            continue;
          }

          // Ensure post-only safety margin vs both anchor and bare Binance book (P1-3)
          const anchorDistBps = this.orderDistanceBps(desiredPrice, anchor, side);
          const bareDistBps = this.orderDistanceBps(desiredPrice, binTick.mid, side);
          if (anchorDistBps < targetBps - config.shrinkTriggerBps || bareDistBps < MIN_BARE_BOOK_SAFE_BPS) {
            if ((slot.order || slot.inFlight) && !slot.awaitingCancelTerminal) {
              await this.cancelSlot(key, mode, signal, true, 'safety_margin');
            }
            sideNotionalAccum += existingOrderNotional();
            continue;
          }

          const desiredQty = qtyFromNotional(levelUsd, desiredPrice, entry.rules.commonQtyStep);
          if (
            isZero(desiredQty)
            || cmp(desiredQty, entry.rules.asterMinQty) < 0
            || cmp(desiredQty, entry.rules.binanceMinQty) < 0
            || cmp(desiredQty, entry.rules.asterMaxQty) > 0
            || cmp(desiredQty, entry.rules.binanceMaxQty) > 0
          ) {
            sideNotionalAccum += existingOrderNotional();
            continue;
          }
          const notional = mul(desiredQty, desiredPrice);
          if (cmp(notional, entry.rules.asterMinNotional) < 0 || cmp(notional, entry.rules.binanceMinNotional) < 0) {
            sideNotionalAccum += existingOrderNotional();
            continue;
          }

          if (slot.inFlight || slot.awaitingCancelTerminal) {
            sideNotionalAccum += Math.max(Number(notional), existingOrderNotional());
            continue; // Phase A strict wait!
          }

          if (slot.order) {
            const curDistBps = this.orderDistanceBps(slot.order.price, anchor, side);
            const curBareDist = this.orderDistanceBps(slot.order.price, binTick.mid, side);
            const tooClose = curDistBps < targetBps - config.shrinkTriggerBps || curBareDist < MIN_BARE_BOOK_SAFE_BPS;
            const tooFar = curDistBps > targetBps + config.expandTriggerBps && (at - slot.order.createdAt >= config.minRestMs);
            if (tooClose) {
              await this.cancelSlot(key, mode, signal, true, 'too_close');
            } else if (tooFar && this.canSpendRefresh(config.maxRestRefreshPerMin, at)) {
              await this.cancelSlot(key, mode, signal, false, 'too_far');
            }
            sideNotionalAccum += existingOrderNotional();
            continue;
          }

          // Phase B: slot is completely empty and confirmed free -> place new GTX order (abort immediately if cancelAll ran mid-loop, Round-2 P0-1)
          if (signal.aborted || this.cancelAllEpoch !== startCancelEpoch) return;
          if (mode === 'shadow' && this.rejectShadowCrossedGtx(slot, desiredPrice, at)) continue;
          if (!this.canSpendRefresh(config.maxRestRefreshPerMin, at)) {
            if (mode === 'shadow') {
              this.emitRecord({
                at,
                symbol: entry.symbol,
                kind: 'quote_budget_skip',
                side,
                tier,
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
          sideNotionalAccum += Number(notional);
          await this.placeSlot(slot, desiredPrice, desiredQty, anchor, targetBps, mode, signal, config.bookFreshnessMs, config.symbolBookFreshnessMs);
        }
      }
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
    if (prior.tier !== 1 && prior.tier !== 2 && prior.tier !== 3) return;
    const key = this.slotKey(prior.symbol, prior.side, prior.tier), slot = this.ensureSlot(key, prior.symbol, prior.side, prior.tier);
    if (slot.order && slot.order.clientOrderId !== prior.clientOrderId) {
      this.onHaltRequired?.(`接针档位已有另一笔委托，须核对原单 ${prior.clientOrderId}`);
      return;
    }
    this.orderToSlot.set(prior.clientOrderId, key);
    slot.order = merged;
    slot.awaitingCancelTerminal = true;
  }

  /** Persist the exchange evidence and reserve or release its original quote slot. */
  observeCatchReport(report: LimitOrderReport, mode: WickMode, receivedAt: number): boolean {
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
    const merged = mergeOrderMonotonic(existing, {
      ...original,
      exchangeOrderId: report.orderId,
      filledQty: report.filledQuantity,
      avgPrice: report.averagePrice,
      reportAt: report.updateTime, statusAt: report.updateTime,
      status: report.status,
      updatedAt: receivedAt,
      closedAt: terminal ? receivedAt : null,
    });
    this.store.upsertOrder(merged);
    this.restoreCatchSlot(existing, merged);
    if (slotKey) {
      const slot = this.slots.get(slotKey);
      if (slot && slot.order?.clientOrderId === report.clientOrderId) {
        if (isTerminalOrderStatus(merged.status)) {
          slot.order = null;
          slot.awaitingCancelTerminal = false;
          slot.cancelChecks = 0;
          // NOTE: Never reset slot.inFlight here — only placeSlot/cancelSlot's own finally block owns inFlight (P0-5)
          this.orderToSlot.delete(report.clientOrderId);
        } else {
          slot.order = merged;
        }
      }
    }

    return true;
  }

  handleOrderUpdate(report: LimitOrderReport, mode: WickMode, receivedAt = this.now()): void {
    if (this.observeCatchReport(report, mode, receivedAt) && !isZero(report.filledQuantity)) {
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
          for (const tier of [1, 2, 3] as const) {
            const slot = this.slots.get(this.slotKey(entry.symbol, side, tier));
            if (!slot?.order || slot.order.mode !== 'shadow') continue;
            const hit = side === 'buy'
              ? cmp(bestAsk, slot.order.price) <= 0
              : cmp(bestBid, slot.order.price) >= 0;
            if (!hit) continue;
            this.tryFillShadowSlot(slot, slot.order.price, at, at, {
              source: 'restDepth',
              asterBid: bestBid,
              asterAsk: bestAsk,
            });
          }
        }
      } catch {
        // Ignore transient depth probe failure
      }
    }
  }

  /** Cancel all catch orders on one symbol (e.g. after a fill or book staleness). */
  async cancelSymbol(symbol: string, mode: WickMode, signal: AbortSignal, onlySide?: 'buy' | 'sell'): Promise<void> {
    const tasks: Promise<boolean>[] = [];
    for (const slot of this.slots.values()) {
      if (slot.symbol !== symbol) continue;
      if (onlySide && slot.side !== onlySide) continue;
      if (!slot.order && !slot.inFlight) continue;
      tasks.push(this.cancelSlot(slot.key, mode, signal, true));
    }
    await Promise.allSettled(tasks);
  }

  /** Cancel every active catch order (including in-flight placements) across all symbols (Round-2 P0-1). */
  async cancelAll(mode: WickMode, signal: AbortSignal): Promise<{ attempted: number; failed: number }> {
    this.cancelAllEpoch++;
    for (const s of this.slots.values()) {
      if (s.inFlight || s.order !== null) s.pendingCancel = true;
    }
    // Wait for all in-flight placeSlot/cancelSlot ops (bounded loop handles dual concurrent cancelAll cleanly)
    for (let pass = 0; pass < 3 && this.inFlightOps.size > 0; pass++) {
      await Promise.allSettled([...this.inFlightOps]);
    }
    const activeSlots = [...this.slots.values()].filter(s => s.order !== null);
    let failed = 0;
    await Promise.all(activeSlots.map(async slot => {
      const ok = await this.cancelSlot(slot.key, mode, signal, true);
      if (!ok) failed++;
    }));
    if (failed > 0 && this.inFlightOps.size > 0) {
      await Promise.allSettled([...this.inFlightOps]);
      failed = [...this.slots.values()].filter(s => s.order !== null).length;
    }
    return { attempted: activeSlots.length, failed };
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

  private slotKey(symbol: string, side: 'buy' | 'sell', tier: 1 | 2 | 3): string {
    return `${symbol}:${side}:${tier}`;
  }

  private ensureSlot(key: string, symbol: string, side: 'buy' | 'sell', tier: 1 | 2 | 3): QuoteSlot {
    let slot = this.slots.get(key);
    if (!slot) {
      slot = { key, symbol, side, tier, order: null, inFlight: false, awaitingCancelTerminal: false, pendingCancel: false, opToken: 0, cancelChecks: 0, lastActionAt: 0 };
      this.slots.set(key, slot);
    }
    return slot;
  }

  private trackOp<T>(promise: Promise<T>): Promise<T> {
    this.inFlightOps.add(promise);
    const done = () => { this.inFlightOps.delete(promise); };
    promise.then(done, done);
    return promise;
  }

  private orderDistanceBps(orderPrice: string, refPrice: string, side: 'buy' | 'sell'): number {
    return side === 'sell' ? diffBps(orderPrice, refPrice) : diffBps(refPrice, orderPrice);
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
        note: `影子 GTX -5022 保护拒单 (${slot.side} T${slot.tier} @ ${price}, Aster ${astBook.bid}/${astBook.ask})`,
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
    const currentDb = this.store.getOrder(order.clientOrderId);
    if (currentDb && (currentDb.mode !== 'shadow' || currentDb.closedAt !== null || isTerminalOrderStatus(currentDb.status))) {
      return false;
    }
    const closed = mergeOrderMonotonic(currentDb, {
      ...order,
      filledQty: order.qty,
      avgPrice: fillPrice,
      status: 'filled',
      updatedAt: at,
      closedAt: at,
    });
    this.store.upsertOrder(closed);
    slot.order = null;
    this.orderToSlot.delete(order.clientOrderId);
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
      qty: order.qty,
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
      exchangeOrderId: `shadow-${order.clientOrderId}`,
      symbol: order.symbol,
      side: order.side,
      filledQty: order.qty,
      avgPrice: fillPrice,
      status: 'filled',
      tradeTime,
      receivedAt: at,
      mode: 'shadow',
    });
    return true;
  }

  private placeSlot(
    slot: QuoteSlot,
    price: string,
    qty: string,
    anchorPrice: string,
    targetBps: number,
    mode: WickMode,
    signal: AbortSignal,
    bookFreshnessMs: number,
    symbolBookFreshnessMs: number,
  ): Promise<void> {
    if (slot.inFlight || slot.order || slot.awaitingCancelTerminal) return Promise.resolve();
    slot.inFlight = true;
    slot.pendingCancel = false;
    slot.cancelChecks = 0;
    const token = ++slot.opToken;
    const startCancelEpoch = this.cancelAllEpoch;
    return this.trackOp(this.placeSlotInner(slot, token, startCancelEpoch, price, qty, anchorPrice, targetBps, mode, signal, bookFreshnessMs, symbolBookFreshnessMs));
  }

  private async placeSlotInner(
    slot: QuoteSlot,
    token: number,
    startCancelEpoch: number,
    price: string,
    qty: string,
    anchorPrice: string,
    targetBps: number,
    mode: WickMode,
    signal: AbortSignal,
    bookFreshnessMs: number,
    symbolBookFreshnessMs: number,
  ): Promise<void> {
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
            if (!this.feed.getFreshBook(slot.symbol, bookFreshnessMs, symbolBookFreshnessMs)) throw new Error('发送前 Binance 盘口已过期');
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
            note: `GTX -5022 拒单 (${slot.side} T${slot.tier})`,
          });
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
      if (needsImmediateCancel) {
        slot.awaitingCancelTerminal = true;
        slot.inFlight = false;
        await this.cancelSlot(slot.key, mode, signal, true);
      } else {
        slot.inFlight = false;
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
    // Track in-flight cancelSlot inside inFlightOps so cancelAll/drain waits for completion instead of aborting mid-flight (Round-3 P0-1)
    return this.trackOp(this.cancelSlotInner(slot, order, token, mode, signal, urgent, reason));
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
        const closed = mergeOrderMonotonic(this.store.getOrder(order.clientOrderId), {
          ...order, status: 'canceled', updatedAt: startedAt, closedAt: startedAt,
        });
        this.store.upsertOrder(closed);
        if (slot.opToken === token) {
          slot.order = null;
          slot.awaitingCancelTerminal = false;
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
      this.store.insertTelemetry({
        at: doneAt, mode: orderMode, kind: 'cancel', symbol: order.symbol,
        wsDelayMs: null, prepMs: null, roundTripMs: this.now() - startedAt, expectedSlipBps: null, actualSlipBps: null,
        note: urgent ? '紧急撤单' : '惰性改挂撤单',
      });
      return true;
    } catch {
      if (slot.order?.clientOrderId !== order.clientOrderId) return true;
      return this.unconfirmedCancel(slot, order);
    } finally {
      slot.inFlight = false;
    }
  }
}
