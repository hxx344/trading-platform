// Bilateral far-out GTX ladder quoter with EMA basis smoothing, monotonic HTTP/WS order merging,
// strict Phase A->B cancel discipline, hysteresis re-quoting, momentum circuit breaker, and shadow book matching.
import { randomBytes } from 'node:crypto';
import { POST_ONLY_REJECT_CODE } from '../aster/client.ts';
import { AsterOrderError, type AsterDepth, type LimitOrderReport, type LimitOrderRequest, type OpenOrderSummary } from '../aster/trading.ts';
import { cmp, isZero, mul } from '../decimal.ts';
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
} from './types.ts';

const EMA_ALPHA = 0.08;
const MAX_EMA_BASIS_BPS = 25;
const MIN_BARE_BOOK_SAFE_BPS = 15;
const UNKNOWN_ORDER_VALIDITY_MS = 10_000;
const BASIS_POLL_BATCH_SIZE = 5;

const TERMINAL_ORDER_STATES = new Set<WickOrderRecord['status']>(['filled', 'canceled', 'expired', 'rejected']);

export function isTerminalOrderStatus(status: WickOrderRecord['status']): boolean {
  return TERMINAL_ORDER_STATES.has(status);
}

/** Monotonic merge of an order record so out-of-order HTTP/WS frames never regress terminal state or filledQty (P0-5). */
export function mergeOrderMonotonic(
  existing: WickOrderRecord | null,
  incoming: Omit<WickOrderRecord, 'accountedQty'> & { accountedQty?: string },
): WickOrderRecord {
  if (!existing) {
    return { ...incoming, accountedQty: incoming.accountedQty ?? '0' };
  }
  const existingTerminal = isTerminalOrderStatus(existing.status);
  const incomingTerminal = isTerminalOrderStatus(incoming.status);
  let status: WickOrderRecord['status'] = incoming.status;
  if (existingTerminal && !incomingTerminal) {
    status = existing.status;
  } else if (existing.status === 'filled' && incoming.status !== 'filled') {
    status = 'filled';
  }
  const filledQty = cmp(incoming.filledQty, existing.filledQty) >= 0 ? incoming.filledQty : existing.filledQty;
  const closedAt = existing.closedAt ?? (isTerminalOrderStatus(status) ? (incoming.closedAt ?? incoming.updatedAt) : null);
  return {
    ...existing,
    exchangeOrderId: incoming.exchangeOrderId || existing.exchangeOrderId,
    filledQty,
    accountedQty: existing.accountedQty, // Only mutated atomically by store.claimOrderFillDelta
    avgPrice: incoming.avgPrice ?? existing.avgPrice,
    status,
    positionId: incoming.positionId ?? existing.positionId,
    updatedAt: Math.max(existing.updatedAt, incoming.updatedAt),
    closedAt,
  };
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
  avgPrice: string;
  status: LimitOrderReport['status'];
  tradeTime: number;
  receivedAt: number;
  mode: WickMode;
}

export interface QuoterDeps {
  asterAccountId: string;
  aster: QuoterAsterApi;
  feed: BinanceBookFeed;
  store: WickStore;
  onFill: (fill: QuoterFillEvent) => void;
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
  /** Consecutive explicit null queryOrder answers for unknown orders after request validity window. */
  unknownNullReads: number;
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
  private readonly store: WickStore;
  private readonly onFill: (fill: QuoterFillEvent) => void;
  private readonly now: () => number;

  private readonly slots = new Map<string, QuoteSlot>();
  private readonly orderToSlot = new Map<string, string>();
  private readonly emaBasis = new Map<string, number>();
  private readonly momentumCool = new Map<string, { buyUntil: number; sellUntil: number }>();
  private readonly refreshStamps: number[] = [];
  private readonly inFlightOps = new Set<Promise<unknown>>();
  private cancelAllEpoch = 0;
  private basisCursor = 0;

  constructor(deps: QuoterDeps) {
    this.asterAccountId = deps.asterAccountId;
    this.aster = deps.aster;
    this.feed = deps.feed;
    this.store = deps.store;
    this.onFill = deps.onFill;
    this.now = deps.now ?? Date.now;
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
    const clampedSample = Math.max(-MAX_EMA_BASIS_BPS, Math.min(MAX_EMA_BASIS_BPS, rawBps));
    const prev = this.emaBasis.get(symbol);
    const next = prev === undefined ? clampedSample : prev * (1 - EMA_ALPHA) + clampedSample * EMA_ALPHA;
    const rounded = Number(Math.max(-MAX_EMA_BASIS_BPS, Math.min(MAX_EMA_BASIS_BPS, next)).toFixed(2));
    this.emaBasis.set(symbol, rounded);
    return rounded;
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
      }
      void this.cancelSlot(this.slotKey(tick.symbol, 'buy', 1), mode, signal, true).catch(() => undefined);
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
      }
      void this.cancelSlot(this.slotKey(tick.symbol, 'sell', 1), mode, signal, true).catch(() => undefined);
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
          void this.cancelSlot(slot.key, mode, signal, true).catch(() => undefined);
        }
      }
    }
  }

  /** Reconcile all desired catch quote slots against active universe, risk caps, and hysteresis. */
  async reconcileAll(params: {
    universe: readonly UniverseSymbolEntry[];
    config: WickConfig;
    mode: WickMode;
    canOpenNew: boolean;
    blockedSymbols: ReadonlySet<string>;
    signal: AbortSignal;
  }): Promise<void> {
    const { universe, config, mode, canOpenNew, blockedSymbols, signal } = params;
    const startCancelEpoch = this.cancelAllEpoch;
    const at = this.now();
    const activeBySymbol = new Map(universe.map(u => [u.symbol, u]));
    const btcMom = this.feed.getMomentum('BTCUSDT');
    const btcCrash = btcMom.range60sBps >= config.btc1mCrashBps;

    // 1. Cancel slots whose symbol left universe, is blocked, or quoting paused
    for (const slot of this.slots.values()) {
      if (!slot.order || slot.inFlight || slot.awaitingCancelTerminal) continue;
      const entry = activeBySymbol.get(slot.symbol);
      if (!canOpenNew || !entry || blockedSymbols.has(slot.symbol) || entry.basisPaused || entry.fundingPaused) {
        await this.cancelSlot(slot.key, mode, signal, true);
      }
    }
    if (!canOpenNew || signal.aborted || this.cancelAllEpoch !== startCancelEpoch) return;

    // 2. Reconcile each active universe symbol
    for (const entry of universe) {
      if (signal.aborted || this.cancelAllEpoch !== startCancelEpoch) return;
      if (blockedSymbols.has(entry.symbol) || entry.basisPaused || entry.fundingPaused) continue;
      const binTick = this.feed.getBook(entry.symbol, config.bookFreshnessMs);
      if (!binTick) {
        await this.cancelSymbol(entry.symbol, mode, signal);
        continue;
      }

      const profile = entry.tier === 'A' ? config.tierA : config.tierB;
      const anchor = this.anchorPriceFor(entry.symbol, binTick, entry.rules.asterTickSize);
      const cool = this.momentumCool.get(entry.symbol);

      for (const side of ['buy', 'sell'] as const) {
        let sideNotionalAccum = 0;
        for (const tierIdx of [0, 1, 2] as const) {
          const tier = (tierIdx + 1) as 1 | 2 | 3;
          const level = profile.levels[tierIdx]!;
          const key = this.slotKey(entry.symbol, side, tier);
          const slot = this.ensureSlot(key, entry.symbol, side, tier);

          const tier1Cooling = tier === 1 && cool !== undefined && (side === 'buy' ? cool.buyUntil > at : cool.sellUntil > at);
          if (tier1Cooling) {
            if (slot.order && !slot.inFlight && !slot.awaitingCancelTerminal) {
              await this.cancelSlot(key, mode, signal, true);
            }
            continue;
          }

          const remainingCap = profile.maxSymbolSideUsd - sideNotionalAccum;
          const levelUsd = Math.min(level.notionalUsd, remainingCap);
          if (levelUsd <= 0) {
            if (slot.order && !slot.inFlight && !slot.awaitingCancelTerminal) {
              await this.cancelSlot(key, mode, signal, true);
            }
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
          if (isZero(desiredPrice)) continue;

          // Ensure post-only safety margin vs both anchor and bare Binance book (P1-3)
          const anchorDistBps = this.orderDistanceBps(desiredPrice, anchor, side);
          const bareDistBps = this.orderDistanceBps(desiredPrice, binTick.mid, side);
          if (anchorDistBps < targetBps - config.shrinkTriggerBps || bareDistBps < MIN_BARE_BOOK_SAFE_BPS) {
            if (slot.order && !slot.inFlight && !slot.awaitingCancelTerminal) {
              await this.cancelSlot(key, mode, signal, true);
            }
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
            continue;
          }
          const notional = mul(desiredQty, desiredPrice);
          if (cmp(notional, entry.rules.asterMinNotional) < 0 || cmp(notional, entry.rules.binanceMinNotional) < 0) {
            continue;
          }
          sideNotionalAccum += Number(notional);

          if (slot.inFlight || slot.awaitingCancelTerminal) continue; // Phase A strict wait!

          if (slot.order) {
            const curDistBps = this.orderDistanceBps(slot.order.price, anchor, side);
            const curBareDist = this.orderDistanceBps(slot.order.price, binTick.mid, side);
            const tooClose = curDistBps < targetBps - config.shrinkTriggerBps || curBareDist < MIN_BARE_BOOK_SAFE_BPS;
            const tooFar = curDistBps > targetBps + config.expandTriggerBps && (at - slot.order.createdAt >= config.minRestMs);
            if (tooClose) {
              await this.cancelSlot(key, mode, signal, true);
            } else if (tooFar && this.canSpendRefresh(config.maxRestRefreshPerMin, at)) {
              await this.cancelSlot(key, mode, signal, false);
            }
            continue;
          }

          // Phase B: slot is completely empty and confirmed free -> place new GTX order (abort immediately if cancelAll ran mid-loop, Round-2 P0-1)
          if (signal.aborted || this.cancelAllEpoch !== startCancelEpoch) return;
          if (!this.canSpendRefresh(config.maxRestRefreshPerMin, at)) continue;
          await this.placeSlot(slot, desiredPrice, desiredQty, anchor, targetBps, mode, signal);
        }
      }
    }
  }

  /** Reconcile slots stuck in `awaitingCancelTerminal` (canceling / unknown) against live openOrders (P1-3). */
  async reconcileStuckSlots(venueOpenMap: ReadonlyMap<string, OpenOrderSummary>, signal: AbortSignal): Promise<void> {
    const at = this.now();
    for (const slot of this.slots.values()) {
      if (signal.aborted) return;
      if (!slot.order || slot.inFlight || !slot.awaitingCancelTerminal) continue;
      const ord = slot.order;
      if (ord.mode !== 'live') continue;

      if (venueOpenMap.has(ord.clientOrderId)) {
        // Still resting on venue -> retry cancel
        slot.unknownNullReads = 0;
        await this.cancelSlot(slot.key, 'live', signal, true);
        continue;
      }

      // Not in openOrders -> query order status explicitly; NEVER swallow query errors
      try {
        const queried = await this.aster.queryOrder(this.asterAccountId, ord.symbol, ord.clientOrderId, { signal });
        if (queried) {
          slot.unknownNullReads = 0;
          this.handleOrderUpdate(queried, 'live', this.now());
          if (!isTerminalOrderStatus(queried.status)) {
            await this.cancelSlot(slot.key, 'live', signal, true);
          }
        } else {
          // Explicit -2013 not found: unknown orders require >= UNKNOWN_ORDER_VALIDITY_MS + 2 null reads;
          // known canceling/new orders require 2 consecutive clean null reads so transient -2011 errors never leak slots (P1-2).
          const eligible = ord.status === 'unknown' ? (at - ord.createdAt >= UNKNOWN_ORDER_VALIDITY_MS) : true;
          if (eligible) {
            slot.unknownNullReads++;
            if (slot.unknownNullReads >= 2) {
              const merged = mergeOrderMonotonic(this.store.getOrder(ord.clientOrderId), {
                ...ord, status: 'canceled', updatedAt: at, closedAt: at,
              });
              this.store.upsertOrder(merged);
              slot.order = null;
              slot.awaitingCancelTerminal = false;
              slot.pendingCancel = false;
              slot.unknownNullReads = 0;
              this.orderToSlot.delete(ord.clientOrderId);
            }
          }
        }
      } catch {
        // Transient query error: reset consecutive null count and keep slot locked safely
        slot.unknownNullReads = 0;
      }
    }
  }

  /** Handle an incoming Aster ORDER_TRADE_UPDATE or REST order report for `wk-*` catch orders (monotonic merge, P0-5). */
  handleOrderUpdate(report: LimitOrderReport, mode: WickMode, receivedAt = this.now()): void {
    const slotKey = this.orderToSlot.get(report.clientOrderId);
    const existing = this.store.getOrder(report.clientOrderId);
    if (existing && existing.role === 'catch') {
      const terminal = isTerminalOrderStatus(report.status);
      const merged = mergeOrderMonotonic(existing, {
        ...existing,
        exchangeOrderId: report.orderId || existing.exchangeOrderId,
        filledQty: report.filledQuantity,
        avgPrice: report.averagePrice ?? existing.avgPrice,
        status: report.status,
        updatedAt: receivedAt,
        closedAt: terminal ? receivedAt : null,
      });
      this.store.upsertOrder(merged);
      if (slotKey) {
        const slot = this.slots.get(slotKey);
        if (slot && slot.order?.clientOrderId === report.clientOrderId) {
          if (isTerminalOrderStatus(merged.status)) {
            slot.order = null;
            slot.awaitingCancelTerminal = false;
            slot.unknownNullReads = 0;
            // NOTE: Never reset slot.inFlight here — only placeSlot/cancelSlot's own finally block owns inFlight (P0-5)
            this.orderToSlot.delete(report.clientOrderId);
          } else {
            slot.order = merged;
          }
        }
      }
    }

    if (!isZero(report.filledQuantity)) {
      this.onFill({
        clientOrderId: report.clientOrderId,
        exchangeOrderId: report.orderId || null,
        symbol: report.symbol,
        side: report.side,
        filledQty: report.filledQuantity,
        avgPrice: report.averagePrice ?? report.price ?? '0',
        status: report.status,
        tradeTime: report.tradeTime ?? report.updateTime ?? receivedAt,
        receivedAt,
        mode,
      });
    }
  }

  /** Round-robin basis refresh & shadow virtual book fill check (rate-budget friendly: 5 symbols per round, P1-1/P1-3). */
  async pollShadowAndBasis(universe: readonly UniverseSymbolEntry[], mode: WickMode, signal: AbortSignal): Promise<void> {
    if (universe.length === 0) return;
    const count = Math.min(BASIS_POLL_BATCH_SIZE, universe.length);
    for (let i = 0; i < count; i++) {
      if (signal.aborted) return;
      const entry = universe[(this.basisCursor++) % universe.length]!;
      const binTick = this.feed.getBook(entry.symbol);
      if (!binTick) continue;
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
            if (!slot?.order || slot.inFlight) continue;
            const hit = side === 'buy'
              ? cmp(bestAsk, slot.order.price) <= 0
              : cmp(bestBid, slot.order.price) >= 0;
            if (!hit) continue;
            const order = slot.order;
            const closed = mergeOrderMonotonic(this.store.getOrder(order.clientOrderId), {
              ...order,
              filledQty: order.qty,
              avgPrice: order.price,
              status: 'filled',
              updatedAt: at,
              closedAt: at,
            });
            this.store.upsertOrder(closed);
            slot.order = null;
            this.orderToSlot.delete(order.clientOrderId);
            this.onFill({
              clientOrderId: order.clientOrderId,
              exchangeOrderId: `shadow-${order.clientOrderId}`,
              symbol: order.symbol,
              side: order.side,
              filledQty: order.qty,
              avgPrice: order.price,
              status: 'filled',
              tradeTime: at,
              receivedAt: at,
              mode: 'shadow',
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
      slot = { key, symbol, side, tier, order: null, inFlight: false, awaitingCancelTerminal: false, pendingCancel: false, opToken: 0, unknownNullReads: 0, lastActionAt: 0 };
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

  private placeSlot(
    slot: QuoteSlot,
    price: string,
    qty: string,
    anchorPrice: string,
    targetBps: number,
    mode: WickMode,
    signal: AbortSignal,
  ): Promise<void> {
    if (slot.inFlight || slot.order || slot.awaitingCancelTerminal) return Promise.resolve();
    slot.inFlight = true;
    slot.pendingCancel = false;
    const token = ++slot.opToken;
    const startCancelEpoch = this.cancelAllEpoch;
    return this.trackOp(this.placeSlotInner(slot, token, startCancelEpoch, price, qty, anchorPrice, targetBps, mode, signal));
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
  ): Promise<void> {
    const at = this.now();
    const clientOrderId = makeOrderId('c', slot.tier);
    const record: WickOrderRecord = {
      clientOrderId,
      exchangeOrderId: null,
      mode,
      symbol: slot.symbol,
      role: 'catch',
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
        this.store.upsertOrder(record);
        slot.order = record;
        this.orderToSlot.set(clientOrderId, slot.key);
        slot.lastActionAt = at;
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
            this.store.upsertOrder(record);
            this.orderToSlot.set(clientOrderId, slot.key);
            slot.order = record;
            persisted = true;
          },
        },
      );

      const doneAt = this.now();
      // Monotonic merge against latest DB row so an earlier WS `filled` frame is NEVER overwritten by a stale HTTP `new` response (P0-5)
      const currentDb = this.store.getOrder(clientOrderId);
      const merged = mergeOrderMonotonic(currentDb, {
        ...record,
        exchangeOrderId: report.orderId,
        filledQty: report.filledQuantity,
        avgPrice: report.averagePrice,
        status: report.status,
        updatedAt: doneAt,
        closedAt: isTerminalOrderStatus(report.status) ? doneAt : null,
      });
      this.store.upsertOrder(merged);
      slot.lastActionAt = doneAt;

      if (slot.opToken === token) {
        if (isTerminalOrderStatus(merged.status)) {
          slot.order = null;
          slot.awaitingCancelTerminal = false;
          this.orderToSlot.delete(clientOrderId);
        } else {
          slot.order = merged;
        }
      }
      if (!isZero(report.filledQuantity)) {
        this.handleOrderUpdate(report, 'live', doneAt);
      }
    } catch (error) {
      const errAt = this.now();
      if (error instanceof AsterOrderError && error.venueCode === POST_ONLY_REJECT_CODE) {
        this.store.insertTelemetry({
          at: errAt, mode, kind: 'gtx_reject', symbol: slot.symbol,
          wsDelayMs: null, prepMs: null, roundTripMs: errAt - at, expectedSlipBps: null, actualSlipBps: null,
          note: `GTX -5022 拒单 (${slot.side} T${slot.tier})`,
        });
        if (persisted) {
          const merged = mergeOrderMonotonic(this.store.getOrder(clientOrderId), { ...record, status: 'rejected', updatedAt: errAt, closedAt: errAt });
          this.store.upsertOrder(merged);
        }
        if (slot.opToken === token) {
          slot.order = null;
          slot.awaitingCancelTerminal = false;
          this.orderToSlot.delete(clientOrderId);
        }
      } else if (error instanceof AsterOrderError && error.kind === 'rejected') {
        if (persisted) {
          const merged = mergeOrderMonotonic(this.store.getOrder(clientOrderId), { ...record, status: 'rejected', updatedAt: errAt, closedAt: errAt });
          this.store.upsertOrder(merged);
        }
        if (slot.opToken === token) {
          slot.order = null;
          slot.awaitingCancelTerminal = false;
          this.orderToSlot.delete(clientOrderId);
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
            slot.unknownNullReads = 0;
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

  private cancelSlot(key: string, mode: WickMode, signal: AbortSignal, urgent: boolean): Promise<boolean> {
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
    return this.trackOp(this.cancelSlotInner(slot, order, token, mode, signal, urgent));
  }

  private async cancelSlotInner(
    slot: QuoteSlot,
    order: WickOrderRecord,
    token: number,
    mode: WickMode,
    signal: AbortSignal,
    urgent: boolean,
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
            if (!isTerminalOrderStatus(cur.status) && cur.status !== 'unknown') {
              this.store.upsertOrder({ ...cur, status: 'canceling', updatedAt: this.now() });
            }
          },
        },
      );
      const doneAt = this.now();
      this.store.insertTelemetry({
        at: doneAt, mode: orderMode, kind: 'cancel', symbol: order.symbol,
        wsDelayMs: null, prepMs: null, roundTripMs: doneAt - startedAt, expectedSlipBps: null, actualSlipBps: null,
        note: urgent ? '紧急撤单' : '惰性改挂撤单',
      });

      if ('missing' in res) {
        // -2011: order already finished on venue; MUST query without swallowing network errors (P0-5)
        try {
          const queried = await this.aster.queryOrder(this.asterAccountId, order.symbol, order.clientOrderId, { signal });
          if (queried) {
            this.handleOrderUpdate(queried, 'live', doneAt);
            return isTerminalOrderStatus(queried.status);
          }
          // Explicit -2013 not found: NEVER release an `unknown` order early before UNKNOWN_ORDER_VALIDITY_MS + 2 null reads (Round-3 P1-1)
          const latestDb = this.store.getOrder(order.clientOrderId) ?? order;
          if (order.status === 'unknown' || latestDb.status === 'unknown') {
            return false;
          }
          const closed = mergeOrderMonotonic(latestDb, {
            ...order, status: 'canceled', updatedAt: doneAt, closedAt: doneAt,
          });
          this.store.upsertOrder(closed);
          if (slot.opToken === token) {
            slot.order = null;
            slot.awaitingCancelTerminal = false;
            slot.pendingCancel = false;
            this.orderToSlot.delete(order.clientOrderId);
          }
          return true;
        } catch {
          // Query failed due to network/rate limit: keep awaitingCancelTerminal=true & closedAt=null for REST fallback
          return false;
        }
      }

      this.handleOrderUpdate(res, 'live', doneAt);
      if (slot.opToken === token && slot.order?.clientOrderId === order.clientOrderId && isTerminalOrderStatus(res.status)) {
        slot.order = null;
        slot.awaitingCancelTerminal = false;
        this.orderToSlot.delete(order.clientOrderId);
      }
      return true;
    } catch {
      // Leave awaitingCancelTerminal = true so Phase B never duplicates and reconcileStuckSlots retries
      return false;
    } finally {
      slot.inFlight = false;
    }
  }
}
