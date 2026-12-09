// Mean-reversion and timeout unwinder for aster-wick.
// Enforces:
// - Synchronous per-position single-flight lock before any await (P0-2)
// - Single durable transactional fill accounting entry (`wick_orders.accounted_qty`) shared by WS & HTTP (P0-1/P0-2)
// - Bounded query verification on Aster `uncertain` unwind orders before retrying (P0-2)
// - Dynamic contract rule fallback via aster.limitRule + binance.instrument when symbol left universe (P1-5)
// - Freshness-checked book reads and guaranteed maker cancel before finalizing close (P1-5)
import { ContractError } from '../contracts.ts';
import { randomBytes } from 'node:crypto';
import { anySignal } from '../any-signal.mjs';
import {
  AsterOrderError,
  type AsterDepth,
  type LimitMarketRule,
  type LimitOrderReport,
  type LimitOrderRequest,
  type MarketOrderRequest,
  type ModifyLimitOrderRequest,
} from '../aster/trading.ts';
import { VenueError, type VenueConnector } from '../connector.ts';
import { add, cmp, floorToStep, isZero, min, mul, sub } from '../decimal.ts';
import type { AsterAggTrade, AsterBookTick } from './aster-feed.ts';
import type { BinanceBookFeed } from './binance-feed.ts';
import type { WickHedger } from './hedger.ts';
import { pnlForPosition } from './pnl.ts';
import { assertWickReport, isTerminalOrderStatus, mergeOrderMonotonic } from './quoter.ts';
import type { WickStore } from './store.ts';
import {
  accrueFill,
  commonDecimalStep,
  diffBps,
  priceAtOffsetBps,
  sanitizeErrorText,
  WICK_HEDGE_PREFIX,
  WICK_ORDER_PREFIX,
  type UniverseSymbolEntry,
  type WickConfig,
  type WickOrderRecord,
  type WickPositionRecord,
  type WickRecordingEventInput,
} from './types.ts';

export { computePositionPnl } from './pnl.ts';
const MAKER_REPRICE_MS = 2_000;
const REST_DEPTH_MIN_INTERVAL_MS = 1_000;
const UNCERTAIN_ASTER_BACKOFF_MS = [300, 1_000, 2_000, 4_000, 5_000];
const BINANCE_TAKER_FEE_RATE = 0.0004;

export interface UnwinderAsterApi {
  placeLimit(accountId: string, request: LimitOrderRequest, options: { signal: AbortSignal; beforeSend: () => void }): Promise<LimitOrderReport>;
  placeMarket(accountId: string, request: MarketOrderRequest, options: { signal: AbortSignal; beforeSend: () => void }): Promise<LimitOrderReport>;
  cancelOrder(accountId: string, symbol: string, clientOrderId: string, options: { signal: AbortSignal; beforeSend: () => void; urgent?: boolean }): Promise<{ missing: true } | LimitOrderReport>;
  modifyLimit?(accountId: string, request: ModifyLimitOrderRequest, options: { signal: AbortSignal; beforeSend: () => void; urgent?: boolean }): Promise<{ missing: true } | LimitOrderReport>;
  queryOrder(accountId: string, symbol: string, clientOrderId: string, options: { signal: AbortSignal }): Promise<LimitOrderReport | null>;
  limitRule(symbol: string, options: { signal: AbortSignal }): Promise<LimitMarketRule>;
  depth(symbol: string, limit: number, options: { signal: AbortSignal }): Promise<AsterDepth>;
}

export interface UnwinderDeps {
  asterAccountId: string;
  aster: UnwinderAsterApi;
  binance: Pick<VenueConnector, 'instrument'>;
  hedger: WickHedger;
  feed: BinanceBookFeed;
  getAsterBook?: (symbol: string, maxAgeMs?: number) => { bid: string; ask: string; mid: string; bidQty?: string | null; askQty?: string | null } | null;
  store: WickStore;
  getUniverseEntry: (symbol: string) => UniverseSymbolEntry | undefined;
  onPositionClosed?: (pos: WickPositionRecord) => void;
  onRecordEvent?: (ev: WickRecordingEventInput) => void;
  onHaltRequired: (reason: string, positionId: string) => void;
  onAlert: (category: 'fault' | 'progress', text: string) => void;
  now?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

interface ActiveUnwindState {
  positionId: string;
  startedAt: number;
  makerOrder: WickOrderRecord | null;
  lastRepriceAt: number;
  forcedIoc: boolean;
  timeoutMakerStartedAt: number | null;
  vacuumAlerted: boolean;
  lastTriggerReason: string;
  shadowTriggerRecorded: boolean;
}

function dustCloseThresholdUsd(pos: WickPositionRecord): number {
  if (pos.mode !== 'shadow') return 15;
  const openUsd = Number(pos.asterQty) * Number(pos.asterAvgPrice);
  return Number.isFinite(openUsd) && openUsd > 0 ? Math.min(15, openUsd * 0.1) : 15;
}

/**
 * Compute a guarded post-only GTX unwind price on Aster.
 * - Never prices worse than `allowedMakerSpreadBps` against Binance reference price.
 * - Never crosses opposite Aster BBO (`< astAsk` for buys, `> astBid` for sells when spread > 1 tick).
 * - When `aggressive` is true and our own resting order already sits alone at BBO (or ahead of lagged BBO),
 *   holds its price instead of self-front-running toward the spread cap.
 * - When Aster BBO is wide (> 25 bps) and lagging Binance by > 25 bps, steps toward Binance fair value
 *   while staying strictly inside both the spread ceiling/floor and post-only boundary.
 */
export function computeMakerUnwindPrice(params: {
  closeSide: 'buy' | 'sell';
  astBid: string;
  astAsk: string;
  binBid: string;
  binAsk: string;
  tickSize: string;
  allowedMakerSpreadBps: number;
  aggressive: boolean;
  restingOrderPrice?: string | null;
  restingOrderQty?: string | null;
  astBidQty?: string | null;
  astAskQty?: string | null;
}): string {
  const {
    closeSide, astBid, astAsk, binBid, binAsk, tickSize, allowedMakerSpreadBps, aggressive,
    restingOrderPrice, restingOrderQty, astBidQty, astAskQty,
  } = params;
  const astBidSnap = priceAtOffsetBps(astBid, 0, tickSize, 'floor');
  const astAskSnap = priceAtOffsetBps(astAsk, 0, tickSize, 'ceil');
  const astBboSpreadBps = diffBps(astAskSnap, astBidSnap);
  const hasSpreadGap = cmp(sub(astAskSnap, astBidSnap), tickSize) > 0;

  if (closeSide === 'buy') {
    const ceilPx = priceAtOffsetBps(binBid, allowedMakerSpreadBps, tickSize, 'floor');
    const postOnlyMax = hasSpreadGap && cmp(sub(astAskSnap, tickSize), astBidSnap) >= 0
      ? sub(astAskSnap, tickSize)
      : astBidSnap;
    const maxAllowed = cmp(ceilPx, postOnlyMax) <= 0 ? ceilPx : postOnlyMax;
    const wideLagged = astBboSpreadBps > 25 && diffBps(binBid, astBidSnap) > 25;
    const fairPx = wideLagged ? priceAtOffsetBps(binBid, 0, tickSize, 'floor') : null;

    if (!aggressive) {
      let desired = min(astBidSnap, maxAllowed);
      if (fairPx) {
        const improved = min(fairPx, maxAllowed);
        if (cmp(improved, desired) > 0) desired = improved;
      }
      return desired;
    }
    const restingSnap = restingOrderPrice ? priceAtOffsetBps(restingOrderPrice, 0, tickSize, 'floor') : null;
    const alreadyAhead = Boolean(restingSnap && cmp(restingSnap, astBidSnap) > 0 && cmp(restingSnap, astAskSnap) < 0);
    const atTopAlone = Boolean(
      restingSnap
      && cmp(restingSnap, astBidSnap) === 0
      && (!astBidQty || !restingOrderQty || cmp(astBidQty, restingOrderQty) <= 0),
    );
    let leadPx = alreadyAhead
      ? restingSnap!
      : hasSpreadGap && !atTopAlone
        ? add(astBidSnap, tickSize)
        : astBidSnap;
    if (fairPx && cmp(fairPx, leadPx) > 0) leadPx = fairPx;
    return min(leadPx, maxAllowed);
  }

  const floorPx = priceAtOffsetBps(binAsk, -allowedMakerSpreadBps, tickSize, 'ceil');
  const postOnlyMin = hasSpreadGap && cmp(add(astBidSnap, tickSize), astAskSnap) <= 0
    ? add(astBidSnap, tickSize)
    : astAskSnap;
  const minAllowed = cmp(floorPx, postOnlyMin) >= 0 ? floorPx : postOnlyMin;
  const wideLagged = astBboSpreadBps > 25 && diffBps(astAskSnap, binAsk) > 25;
  const fairPx = wideLagged ? priceAtOffsetBps(binAsk, 0, tickSize, 'ceil') : null;

  if (!aggressive) {
    let desired = cmp(astAskSnap, minAllowed) >= 0 ? astAskSnap : minAllowed;
    if (fairPx) {
      const improved = cmp(fairPx, minAllowed) >= 0 ? fairPx : minAllowed;
      if (cmp(improved, desired) < 0) desired = improved;
    }
    return desired;
  }
  const restingSnap = restingOrderPrice ? priceAtOffsetBps(restingOrderPrice, 0, tickSize, 'ceil') : null;
  const alreadyAhead = Boolean(restingSnap && cmp(restingSnap, astAskSnap) < 0 && cmp(restingSnap, astBidSnap) > 0);
  const atTopAlone = Boolean(
    restingSnap
    && cmp(restingSnap, astAskSnap) === 0
    && (!astAskQty || !restingOrderQty || cmp(astAskQty, restingOrderQty) <= 0),
  );
  let leadPx = alreadyAhead
    ? restingSnap!
    : hasSpreadGap && !atTopAlone && cmp(sub(astAskSnap, tickSize), '0') > 0
      ? sub(astAskSnap, tickSize)
      : astAskSnap;
  if (fairPx && cmp(fairPx, leadPx) < 0) leadPx = fairPx;
  return cmp(leadPx, minAllowed) >= 0 ? leadPx : minAllowed;
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const sig = anySignal([signal], ms);
    sig.addEventListener('abort', () => resolve(), { once: true });
  });
}

function makeUnwindOrderId(): string {
  return `${WICK_ORDER_PREFIX}u0-${randomBytes(6).toString('hex')}`;
}

export class WickUnwinder {
  private readonly asterAccountId: string;
  private readonly aster: UnwinderAsterApi;
  private readonly binance: Pick<VenueConnector, 'instrument'>;
  private readonly hedger: WickHedger;
  private readonly feed: BinanceBookFeed;
  private readonly getAsterBook?: (symbol: string, maxAgeMs?: number) => { bid: string; ask: string; mid: string; bidQty?: string | null; askQty?: string | null } | null;
  private readonly store: WickStore;
  private readonly getUniverseEntry: (symbol: string) => UniverseSymbolEntry | undefined;
  private readonly onPositionClosed?: (pos: WickPositionRecord) => void;
  private readonly onRecordEvent?: (ev: WickRecordingEventInput) => void;
  private readonly onHaltRequired: (reason: string, positionId: string) => void;
  private readonly onAlert: (category: 'fault' | 'progress', text: string) => void;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;

  private readonly active = new Map<string, ActiveUnwindState>();
  private readonly orderToPos = new Map<string, string>();
  private readonly shadowMakerBySymbol = new Map<string, Set<string>>();
  /** Synchronous per-position lock acquired BEFORE any await (P0-2). */
  private readonly inFlightPositions = new Set<string>();
  /** Per-position queue serializing concurrent WS & HTTP unwind report arrivals. */
  private readonly reportQueues = new Map<string, Promise<void>>();
  private readonly ruleCache = new Map<string, { tickSize: string; commonQtyStep: string }>();
  /** Caps non-forced REST depth fallback to <= 1Hz per symbol even during fast-wake ticks. */
  private readonly restDepthCache = new Map<string, { bid: string; ask: string; bids: [string, string][]; asks: [string, string][]; at: number }>();

  constructor(deps: UnwinderDeps) {
    this.asterAccountId = deps.asterAccountId;
    this.aster = deps.aster;
    this.binance = deps.binance;
    this.hedger = deps.hedger;
    this.feed = deps.feed;
    this.getAsterBook = deps.getAsterBook;
    this.store = deps.store;
    this.getUniverseEntry = deps.getUniverseEntry;
    this.onPositionClosed = deps.onPositionClosed;
    this.onRecordEvent = deps.onRecordEvent;
    this.onHaltRequired = deps.onHaltRequired;
    this.onAlert = deps.onAlert;
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? defaultSleep;
  }

  /** Periodic evaluation of all `hedged` and `unwinding` positions. */
  async tick(config: WickConfig, signal: AbortSignal): Promise<void> {
    const positions = this.store.listActivePositions().filter(p => p.status === 'hedged' || p.status === 'unwinding');
    for (const pos of positions) {
      if (signal.aborted) return;
      await this.evaluatePosition(pos, config, signal, false);
    }
  }

  /** Operator manual force-close: immediately triggers Scheme B fast bilateral close. */
  async forceUnwind(positionId: string, config: WickConfig, signal: AbortSignal): Promise<WickPositionRecord> {
    const pos = this.store.getPosition(positionId);
    if (!pos) throw new Error('仓位不存在');
    if (pos.status === 'closed') return pos;
    if (pos.status === 'attention') throw new Error('待人工核对仓位不能直接强平，请先确认或使用人工归档');
    if (pos.status === 'hedging') throw new Error('对冲腿仍在执行中，暂不能强平，请等待对冲完成后再试');
    if (this.inFlightPositions.has(positionId)) throw new ContractError(409, 'unwind_busy', '原仓位正在评估，本次强平尚未受理，可用同一请求编号重试');
    await this.evaluatePosition(pos, config, signal, true);
    const updated = this.store.getPosition(positionId);
    if (!updated || updated.status === 'hedged' || updated.status === 'hedging') {
      throw new ContractError(409, 'unwind_busy', '仓位状态已变化，本次强平尚未受理，可用同一请求编号重试');
    }
    return updated;
  }

  /** Operator manual dismissal of an `attention` position after reconciling on exchanges. */
  dismissAttention(positionId: string, note: string): WickPositionRecord {
    const pos = this.store.getPosition(positionId);
    if (!pos) throw new Error('仓位不存在');
    if (pos.status !== 'attention') throw new Error('只有待人工核对（attention）状态的仓位可以归档');
    const at = this.now();
    const safeNote = sanitizeErrorText(note, 100) || '已确认结清';
    const closed: WickPositionRecord = {
      ...pos,
      status: 'closed',
      closedAt: at,
      updatedAt: at,
      // Explicitly keep netPnlUsd null so dailyClosedStats does not miscount manual dismissal as a win (P2-1)
      netPnlUsd: null,
      attentionReason: `${pos.attentionReason ?? ''} | 人工核对归档：${safeNote}`.trim(),
    };
    this.store.upsertPosition(closed);
    this.clearActivePosition(positionId);
    return closed;
  }

  /** Handle an Aster public `@aggTrade` frame for resting shadow maker unwind orders. */
  handleShadowAsterAggTrade(trade: AsterAggTrade, config: WickConfig, signal: AbortSignal): void {
    const ids = this.shadowMakerBySymbol.get(trade.symbol);
    if (!ids || ids.size === 0 || signal.aborted) return;
    if (!trade.qty || cmp(trade.qty, '0') <= 0) return;
    const at = this.now();
    for (const clientOrderId of [...ids]) {
      const posId = this.orderToPos.get(clientOrderId);
      const order = this.store.getOrder(clientOrderId);
      if (!posId || !order || order.mode !== 'shadow' || order.role !== 'unwind' || isTerminalOrderStatus(order.status)) {
        this.untrackShadowMaker(trade.symbol, clientOrderId);
        continue;
      }
      const priceCmp = cmp(trade.price, order.price);
      const hit = order.side === 'buy'
        ? priceCmp < 0 || (priceCmp === 0 && trade.isBuyerMaker !== false)
        : priceCmp > 0 || (priceCmp === 0 && trade.isBuyerMaker !== true);
      if (!hit) continue;
      void this.applyShadowMakerFill(posId, clientOrderId, trade.qty, trade.tradeTime || at, config, signal).catch(() => undefined);
    }
  }

  /** Handle an Aster public `@bookTicker` frame for resting shadow maker unwind orders. */
  handleShadowAsterBookTicker(tick: AsterBookTick, config: WickConfig, signal: AbortSignal): void {
    const ids = this.shadowMakerBySymbol.get(tick.symbol);
    if (!ids || ids.size === 0 || signal.aborted) return;
    const at = this.now();
    for (const clientOrderId of [...ids]) {
      const posId = this.orderToPos.get(clientOrderId);
      const order = this.store.getOrder(clientOrderId);
      if (!posId || !order || order.mode !== 'shadow' || order.role !== 'unwind' || isTerminalOrderStatus(order.status)) {
        this.untrackShadowMaker(tick.symbol, clientOrderId);
        continue;
      }
      const hit = order.side === 'buy'
        ? cmp(tick.ask, order.price) <= 0
        : cmp(tick.bid, order.price) >= 0;
      if (!hit) continue;
      const availableQty = order.side === 'buy' ? tick.askQty : tick.bidQty;
      if (!availableQty || cmp(availableQty, '0') <= 0) continue;
      void this.applyShadowMakerFill(posId, clientOrderId, availableQty, tick.eventTime || at, config, signal).catch(() => undefined);
    }
  }

  private trackShadowMaker(symbol: string, clientOrderId: string): void {
    let set = this.shadowMakerBySymbol.get(symbol);
    if (!set) {
      set = new Set<string>();
      this.shadowMakerBySymbol.set(symbol, set);
    }
    set.add(clientOrderId);
  }

  private untrackShadowMaker(symbol: string, clientOrderId: string): void {
    const set = this.shadowMakerBySymbol.get(symbol);
    if (!set) return;
    set.delete(clientOrderId);
    if (set.size === 0) this.shadowMakerBySymbol.delete(symbol);
  }

  private clearActivePosition(positionId: string): void {
    const prev = this.active.get(positionId);
    if (prev?.makerOrder) {
      this.untrackShadowMaker(prev.makerOrder.symbol, prev.makerOrder.clientOrderId);
      this.orderToPos.delete(prev.makerOrder.clientOrderId);
    }
    this.active.delete(positionId);
  }

  /**
   * Single unified idempotent entry for ALL `wk-u*` reports (Aster WS push, Scheme A HTTP reply, Scheme B HTTP reply).
   * Atomically claims `accounted_qty` delta in SQLite and dispatches ONLY the remaining Binance gap (P0-1/P0-2).
   */
  async handleAsterUnwindUpdate(
    report: LimitOrderReport,
    config: WickConfig,
    signal: AbortSignal,
    storedFill = false,
    modifyMeta?: { authoritativePrice?: boolean; anchorPrice?: string },
  ): Promise<string> {
    const prior = this.store.getOrder(report.clientOrderId);
    const positionId = this.orderToPos.get(report.clientOrderId) ?? prior?.positionId;
    try { assertWickReport(report, prior, 'unwind', 'live'); }
    catch {
      const reason = `Aster 平仓原单 ${report.clientOrderId} 回报身份不符，请核对`;
      if (positionId && this.store.getPosition(positionId)?.status !== 'closed') this.escalateAttention(positionId, reason);
      else this.onHaltRequired(reason, report.clientOrderId);
      return Promise.resolve('0');
    }
    if (!positionId) {
      this.store.upsertOrder(mergeOrderMonotonic(prior, {
        clientOrderId: report.clientOrderId, exchangeOrderId: report.orderId, mode: 'live', role: 'unwind',
        symbol: report.symbol, side: report.side, tier: 0, price: report.price ?? '0', qty: report.quantity,
        filledQty: report.filledQuantity, avgPrice: report.averagePrice, reportAt: report.updateTime,
        anchorPrice: report.price ?? '0', targetBps: 0, positionId: null,
        status: isZero(report.filledQuantity) ? report.status : 'unknown', createdAt: prior?.createdAt ?? this.now(),
        updatedAt: this.now(), closedAt: isZero(report.filledQuantity) && isTerminalOrderStatus(report.status) ? this.now() : null,
      }));
      if (!isZero(report.filledQuantity)) this.onHaltRequired(`Aster 平仓成交 ${report.clientOrderId} 找不到关联仓位`, report.clientOrderId);
      return Promise.resolve('0');
    }
    return this.enqueueReport(positionId, () => this.applyUnwindReportInternal(positionId, report, config, signal, storedFill, modifyMeta));
  }

  /** Cancel any resting `wk-u*` unwind maker orders (called on stop/drain). */
  async cancelAllMakerUnwinds(signal: AbortSignal, config: WickConfig): Promise<void> {
    for (const state of this.active.values()) {
      if (state.makerOrder) await this.cancelMakerOrder(state.makerOrder, config, signal);
    }
  }

  private hasAccountedTerminal(clientOrderId: string): boolean {
    const order = this.store.getOrder(clientOrderId);
    return !!order && order.closedAt !== null && isTerminalOrderStatus(order.status) &&
      cmp(order.accountedQty, order.filledQty) === 0 &&
      (isZero(order.filledQty) || (order.avgPrice !== null && order.accountedNotional != null &&
        cmp(order.accountedNotional, mul(order.filledQty, order.avgPrice)) === 0));
  }

  private persistBeforeSend(order: WickOrderRecord, positionId: string): void {
    const position = this.store.getPosition(positionId);
    if (this.reportQueues.has(positionId) || !position || (position.status !== 'unwinding' && position.status !== 'hedged') ||
        cmp(sub(position.asterQty, position.asterClosedQty), order.qty) < 0 ||
        this.store.listOrdersForPosition(positionId).some(original => original.role === 'unwind' && !this.hasAccountedTerminal(original.clientOrderId))) {
      throw new Error('平仓原单状态或剩余数量已变化，须先核对原单');
    }
    this.store.upsertOrder(order);
    this.orderToPos.set(order.clientOrderId, positionId);
  }

  private async cancelMakerOrder(order: WickOrderRecord, config: WickConfig, signal: AbortSignal): Promise<boolean> {
    if (order.mode === 'shadow') {
      if (!order.positionId) return true;
      return this.enqueueReport(order.positionId, async () => {
        const current = this.store.getOrder(order.clientOrderId);
        this.untrackShadowMaker(order.symbol, order.clientOrderId);
        this.orderToPos.delete(order.clientOrderId);
        const state = this.active.get(order.positionId!);
        if (state?.makerOrder?.clientOrderId === order.clientOrderId) state.makerOrder = null;
        if (!current) return true;
        if (!isTerminalOrderStatus(current.status)) {
          const at = this.now();
          this.store.upsertOrder({
            ...current,
            status: 'canceled',
            statusAt: Math.max(current.statusAt ?? 0, at),
            updatedAt: at,
            closedAt: current.closedAt ?? at,
          });
        }
        return this.hasAccountedTerminal(order.clientOrderId);
      });
    }
    try {
      const result = await this.aster.cancelOrder(this.asterAccountId, order.symbol, order.clientOrderId, {
        signal, urgent: true, beforeSend: () => {
          const current = this.store.getOrder(order.clientOrderId)!;
          if (current.statusAt == null && !isTerminalOrderStatus(current.status) && current.status !== 'unknown') {
            this.store.upsertOrder({ ...current, status: 'canceling', statusAt: null, updatedAt: this.now() });
          }
        },
      });
      const report = 'missing' in result
        ? await this.aster.queryOrder(this.asterAccountId, order.symbol, order.clientOrderId, { signal })
        : result;
      if (report?.clientOrderId === order.clientOrderId) await this.handleAsterUnwindUpdate(report, config, signal);
    } catch { /* A concurrent WS terminal can still prove the cancel. */ }
    if (this.hasAccountedTerminal(order.clientOrderId)) return true;
    if (!signal.aborted) this.escalateAttention(order.positionId!, `Aster 平仓撤单 ${order.clientOrderId} 未获终态及成交确认，请核对原单`);
    return false;
  }

  private enqueueReport<T>(positionId: string, work: () => Promise<T>): Promise<T> {
    const prev = this.reportQueues.get(positionId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const tail = prev.then(() => gate, () => gate);
    this.reportQueues.set(positionId, tail);
    return (async () => {
      await prev;
      try { return await work(); }
      finally {
        release();
        if (this.reportQueues.get(positionId) === tail) this.reportQueues.delete(positionId);
      }
    })();
  }

  private async applyUnwindReportInternal(
    positionId: string,
    report: LimitOrderReport,
    config: WickConfig,
    signal: AbortSignal,
    storedFill: boolean,
    modifyMeta?: { authoritativePrice?: boolean; anchorPrice?: string },
  ): Promise<string> {
    const at = this.now();
    const existing = this.store.getOrder(report.clientOrderId);
    if (!existing || existing.role !== 'unwind' || existing.positionId !== positionId) return '0';
    // A preceding queued report may have pinned the venue id since this frame was received.
    try { assertWickReport(report, existing, 'unwind', 'live'); }
    catch {
      const reason = `Aster 平仓原单 ${report.clientOrderId} 回报身份不符`;
      if (this.store.getPosition(positionId)?.status === 'closed') this.onHaltRequired(reason, positionId);
      else this.escalateAttention(positionId, reason);
      return '0';
    }
    // Replaying a price/quantity checkpoint supplies no new venue status or clock.
    const merged = storedFill
      ? { ...existing, closedAt: isTerminalOrderStatus(existing.status) ? existing.closedAt ?? at : null }
      : mergeOrderMonotonic(
          existing,
          {
            ...existing, exchangeOrderId: report.orderId || existing.exchangeOrderId,
            price: report.price ?? existing.price,
            anchorPrice: modifyMeta?.anchorPrice ?? existing.anchorPrice,
            priceAt: report.updateTime,
            filledQty: report.filledQuantity,
            avgPrice: report.averagePrice, reportAt: report.updateTime, statusAt: report.updateTime, status: report.status,
            updatedAt: at, closedAt: isTerminalOrderStatus(report.status) ? at : null,
          },
          modifyMeta?.authoritativePrice ? { authoritativePrice: true } : undefined,
        );
    let delta;
    try {
      // Retain the maximum observed quantity if accounting fails or the process stops before COMMIT.
      // Leave a new terminal open for reconciliation until its fill checkpoint and position commit.
      this.store.upsertOrder({ ...merged, closedAt: isTerminalOrderStatus(merged.status) ? existing.closedAt : null });
      delta = this.store.tx(() => {
        this.store.upsertOrder(merged);
        const change = this.store.claimOrderFill(existing, merged.filledQty, merged.avgPrice, merged.reportAt ?? report.updateTime);
        if (!change) return null;
        const cur = this.store.getPosition(positionId);
        if (!cur) throw new Error('平仓委托的关联仓位缺失');
        const total = accrueFill(cur.asterClosedQty, cur.asterCloseAvgPrice, cur.asterCloseNotional, change.qty, change.notional);
        if (cmp(total.qty, cur.asterQty) > 0) throw new Error('累计平仓量超出原仓位');
        const next = {
          ...cur, status: cur.status === 'hedged' ? 'unwinding' as const : cur.status,
          unwindingAt: cur.unwindingAt ?? at, updatedAt: at, asterClosedQty: total.qty,
          asterCloseNotional: total.notional, asterCloseAvgPrice: total.avg,
        };
        if (cur.status === 'closed' && cur.netPnlUsd !== null) Object.assign(next, pnlForPosition(this.store, next));
        this.store.upsertPosition(next);
        return change;
      });
    } catch (error) {
      // Keep the original actionable. The position and accounting checkpoint did not advance.
      const reason = `Aster 平仓原单 ${report.clientOrderId} 待核对：${sanitizeErrorText(error)}`;
      if (this.store.getPosition(positionId)?.status === 'closed' && cmp(existing.accountedQty, report.filledQuantity) === 0) {
        this.onHaltRequired(reason, positionId); // The durable raw correction will be replayed into its original reporting day.
      } else {
        this.escalateAttention(positionId, reason);
      }
      return '0';
    }

    const state = this.active.get(positionId);
    if (isTerminalOrderStatus(merged.status)) this.orderToPos.delete(report.clientOrderId);
    if (state?.makerOrder?.clientOrderId === report.clientOrderId) {
      state.makerOrder = isTerminalOrderStatus(merged.status) ? null : merged;
    }
    const updated = this.store.getPosition(positionId);
    if (updated?.status === 'closed') {
      if (delta && updated.netPnlUsd !== null) this.onPositionClosed?.(updated);
      return delta?.qty ?? '0';
    }
    if (!delta && !isTerminalOrderStatus(merged.status)) return '0';

    // Dispatch Binance unwind ONLY for the true unclosed gap: max(0, min(binanceQty, asterClosedQty) - binanceClosedQty) (P0-2)
    const afterAster = this.store.getPosition(positionId);
    if (afterAster && afterAster.status !== 'closed' && afterAster.status !== 'attention') {
      const targetBinTotal = cmp(afterAster.asterClosedQty, afterAster.binanceQty) <= 0
        ? afterAster.asterClosedQty
        : afterAster.binanceQty;
      const gap = sub(targetBinTotal, afterAster.binanceClosedQty);
      if (cmp(gap, '0') > 0) {
        await this.hedger.executeBinanceUnwind(positionId, gap, config, signal, report.tradeTime ?? at);
      }
      this.checkAndFinalizeClosed(positionId);
    }
    return delta?.qty ?? '0';
  }

  private async resolveUnwindRules(symbol: string, signal: AbortSignal): Promise<{ tickSize: string; commonQtyStep: string }> {
    const entry = this.getUniverseEntry(symbol);
    if (entry) return { tickSize: entry.rules.asterTickSize, commonQtyStep: entry.rules.commonQtyStep };
    const cached = this.ruleCache.get(symbol);
    if (cached) return cached;
    const [astRule, bnInst] = await Promise.all([
      this.aster.limitRule(symbol, { signal }),
      this.binance.instrument(symbol, { signal }),
    ]);
    const resolved = {
      tickSize: astRule.tickSize,
      commonQtyStep: commonDecimalStep(astRule.quantityStep, bnInst.quantityStep),
    };
    this.ruleCache.set(symbol, resolved);
    return resolved;
  }

  private async evaluatePosition(pos: WickPositionRecord, config: WickConfig, signal: AbortSignal, forced: boolean): Promise<void> {
    // Synchronous lock acquired BEFORE any await to stop concurrent tick + forceUnwind double-close (P0-2)
    if (this.inFlightPositions.has(pos.id)) return;
    this.inFlightPositions.add(pos.id);
    try {
      if (pos.mode === 'live') {
        const tracked = this.active.get(pos.id)?.makerOrder?.clientOrderId;
        // Process a previous generation's intents before computing any new order's remaining quantity.
        for (const original of this.store.listOrdersForPosition(pos.id)) {
          if (original.role !== 'unwind' || original.clientOrderId === tracked || this.hasAccountedTerminal(original.clientOrderId)) continue;
          const report = await this.aster.queryOrder(this.asterAccountId, original.symbol, original.clientOrderId, { signal }).catch(() => null);
          if (report) {
            try { assertWickReport(report, original, 'unwind', 'live'); }
            catch { this.escalateAttention(pos.id, `平仓原单 ${original.clientOrderId} 查询回报身份不符`); return; }
            await this.handleAsterUnwindUpdate(report, config, signal);
          }
          if (!this.hasAccountedTerminal(original.clientOrderId)) {
            if (report && !isTerminalOrderStatus(report.status)) {
              if (!await this.cancelMakerOrder(original, config, signal)) return;
            } else {
              this.escalateAttention(pos.id, `平仓原单 ${original.clientOrderId} 未取得终态与完整成交证据，须核对原单`);
              return;
            }
          }
        }
      } else if (pos.mode === 'shadow') {
        const tracked = this.active.get(pos.id)?.makerOrder?.clientOrderId;
        for (const original of this.store.listOrdersForPosition(pos.id)) {
          if (original.role !== 'unwind' || original.clientOrderId === tracked || this.hasAccountedTerminal(original.clientOrderId)) continue;
          const cancelAt = this.now();
          this.store.upsertOrder({
            ...original,
            status: 'canceled',
            statusAt: Math.max(original.statusAt ?? 0, cancelAt),
            updatedAt: cancelAt,
            closedAt: original.closedAt ?? cancelAt,
          });
          this.untrackShadowMaker(original.symbol, original.clientOrderId);
          this.orderToPos.delete(original.clientOrderId);
        }
      }
      const freshPos = this.store.getPosition(pos.id);
      if (!freshPos || freshPos.status === 'closed' || freshPos.status === 'attention' || freshPos.status === 'hedging') return;

      const at = this.now();
      const dustUsd = dustCloseThresholdUsd(freshPos);
      const remainingAster = sub(freshPos.asterQty, freshPos.asterClosedQty);
      const remainingBin = sub(freshPos.binanceQty, freshPos.binanceClosedQty);
      if (!isZero(freshPos.asterClosedQty) && Number(remainingAster) * Number(freshPos.asterAvgPrice) < dustUsd &&
          Number(remainingBin) * Number(freshPos.binanceAvgPrice) < dustUsd) {
        const maker = this.active.get(pos.id)?.makerOrder;
        if (maker && !await this.cancelMakerOrder(maker, config, signal)) return;
        const dustReason = this.active.get(pos.id)?.lastTriggerReason ?? 'dust_close';
        if (this.checkAndFinalizeClosed(pos.id)) {
          if (freshPos.mode === 'shadow') this.recordShadowCloseEvent(pos.id, dustReason, at);
          return;
        }
      }

      // Freshness-enforced Binance book on non-forced path (P1-5 / L100).
      // Prefer fresh Aster public WS BBO to avoid 1Hz REST depth polling; fall back to throttled REST depth (<= 1Hz/symbol) when absent/stale.
      const binTick = forced
        ? this.feed.getBook(freshPos.symbol)
        : this.feed.getFreshBook(freshPos.symbol, config.bookFreshnessMs, config.symbolBookFreshnessMs);
      const wsAstBook = this.getAsterBook?.(freshPos.symbol, Math.max(3_000, config.bookFreshnessMs)) ?? null;
      let astBid: string | null = wsAstBook?.bid ?? null;
      let astAsk: string | null = wsAstBook?.ask ?? null;
      let astBidQty: string | null = wsAstBook?.bidQty ?? null;
      let astAskQty: string | null = wsAstBook?.askQty ?? null;
      let restDepth: { bids: [string, string][]; asks: [string, string][] } | null = null;
      if (!wsAstBook) {
        const cached = this.restDepthCache.get(freshPos.symbol);
        if (!forced && cached && at >= cached.at && at - cached.at < REST_DEPTH_MIN_INTERVAL_MS) {
          astBid = cached.bid;
          astAsk = cached.ask;
          astBidQty = cached.bids[0]?.[1] ?? null;
          astAskQty = cached.asks[0]?.[1] ?? null;
          restDepth = { bids: cached.bids, asks: cached.asks };
        } else {
          const astDepth = await this.aster.depth(freshPos.symbol, 5, { signal }).catch(() => null);
          if (astDepth && astDepth.bids.length && astDepth.asks.length) {
            astBid = astDepth.bids[0]![0];
            astAsk = astDepth.asks[0]![0];
            astBidQty = astDepth.bids[0]![1];
            astAskQty = astDepth.asks[0]![1];
            restDepth = { bids: astDepth.bids, asks: astDepth.asks };
            this.restDepthCache.set(freshPos.symbol, { bid: astBid, ask: astAsk, bids: astDepth.bids, asks: astDepth.asks, at: this.now() });
          }
        }
      }
      const hasAstDepth = Boolean(astBid && astAsk);
      if (!forced && (!binTick || !hasAstDepth)) return;
      const binBid = binTick?.bid ?? freshPos.binanceAvgPrice ?? freshPos.asterAvgPrice;
      const binAsk = binTick?.ask ?? freshPos.binanceAvgPrice ?? freshPos.asterAvgPrice;

      const takerExitSpreadBps = astBid && astAsk
        ? (freshPos.direction === 'long_aster' ? diffBps(binAsk, astBid) : diffBps(astAsk, binBid))
        : Number.POSITIVE_INFINITY;
      const makerExitSpreadBps = astBid && astAsk
        ? (freshPos.direction === 'long_aster' ? diffBps(binAsk, astAsk) : diffBps(astBid, binBid))
        : Number.POSITIVE_INFINITY;
      const astBboSpreadBps = astBid && astAsk ? diffBps(astAsk, astBid) : Number.POSITIVE_INFINITY;
      const maxAutoIocSpreadBps = Math.max(config.maxAsterSpreadBps, 40);
      const iocBookHealthy = hasAstDepth && astBboSpreadBps <= maxAutoIocSpreadBps;

      const holdMs = at - freshPos.openedAt;
      const hardTimeout = holdMs >= config.maxHoldMinutes * 60_000;
      const entrySpread = freshPos.entrySpreadBps ?? 0;
      const targetExitSpreadBps = entrySpread > 0
        ? Math.max(config.exitTargetBps, entrySpread * (1 - config.exitCaptureRatio))
        : config.exitTargetBps;
      const capturedRatio = entrySpread > 0 ? (entrySpread - takerExitSpreadBps) / entrySpread : 0;
      const takerReverted = takerExitSpreadBps <= targetExitSpreadBps;
      const makerReverted = makerExitSpreadBps <= targetExitSpreadBps;
      const reverted = config.unwindMode === 'maker_first'
        ? (takerReverted || makerReverted)
        : takerReverted;

      const entry = this.getUniverseEntry(freshPos.symbol);
      let fundingCostBps = 0;
      let msToFunding = Number.POSITIVE_INFINITY;
      let fundingMakerExit = false;
      let fundingIocExit = false;
      if (entry && entry.nextFundingTime > at && entry.nextFundingTime - at <= config.preFundingCloseMin * 60_000) {
        msToFunding = entry.nextFundingTime - at;
        const netRate = freshPos.direction === 'long_aster'
          ? entry.asterFundingRatePct - entry.binanceFundingRatePct
          : entry.binanceFundingRatePct - entry.asterFundingRatePct;
        fundingCostBps = netRate * 100;
        if (fundingCostBps >= 5) {
          if (makerExitSpreadBps <= Math.max(targetExitSpreadBps, fundingCostBps * 0.8)) {
            fundingMakerExit = true;
          }
          const iocExtraCostBps = Math.max(0, takerExitSpreadBps - Math.max(0, config.exitTargetBps)) + 4;
          if (
            iocBookHealthy
            && fundingCostBps > iocExtraCostBps * 1.2
            && (config.unwindMode === 'bilateral_ioc' || msToFunding <= 60_000)
          ) {
            fundingIocExit = true;
          }
        }
      }

      const shouldUnwind = forced || freshPos.status === 'unwinding' || hardTimeout || reverted || fundingMakerExit || fundingIocExit;
      if (!shouldUnwind) return;

      // Re-read inside transaction AFTER await aster.depth() so concurrent hedger fills or attention escalations are NEVER overwritten (Round-2 P0-2)
      const latestPos = this.store.tx(() => {
        const cur = this.store.getPosition(pos.id);
        if (!cur || cur.status === 'closed' || cur.status === 'attention' || cur.status === 'hedging') return null;
        if (cur.status === 'hedged') {
          const next: WickPositionRecord = { ...cur, status: 'unwinding', unwindingAt: cur.unwindingAt ?? at, updatedAt: at };
          this.store.upsertPosition(next);
          return next;
        }
        return cur;
      });
      if (!latestPos) return;

      let state = this.active.get(latestPos.id);
      if (!state) {
        state = {
          positionId: latestPos.id,
          startedAt: latestPos.unwindingAt ?? at,
          makerOrder: null,
          lastRepriceAt: 0,
          forcedIoc: forced,
          timeoutMakerStartedAt: null,
          vacuumAlerted: false,
          lastTriggerReason: 'continuing',
          shadowTriggerRecorded: false,
        };
        this.active.set(latestPos.id, state);
      }
      if (forced) state.forcedIoc = true;

      const maxTimeoutIocSpreadBps = entrySpread > 0 ? entrySpread + 35 : 60;
      const timeoutIocAcceptable = iocBookHealthy && takerExitSpreadBps <= maxTimeoutIocSpreadBps;

      let useSchemeB = false;
      let aggressiveMaker = false;
      let inVacuumExtended = false;
      let triggerReason = 'continuing';

      if (state.forcedIoc) {
        useSchemeB = true;
        triggerReason = 'forced';
      } else if (hardTimeout) {
        if (config.unwindMode === 'bilateral_ioc' && timeoutIocAcceptable) {
          useSchemeB = true;
          triggerReason = 'hard_timeout';
        } else {
          if (state.timeoutMakerStartedAt === null) state.timeoutMakerStartedAt = at;
          const graceMs = config.makerUnwindTimeoutSec * 1_000;
          const vacuumExtendMs = Math.max(config.makerUnwindTimeoutSec * 3, 300) * 1_000;
          const timeoutElapsed = at - state.timeoutMakerStartedAt;
          if (timeoutElapsed < graceMs) {
            useSchemeB = false;
            aggressiveMaker = true;
            triggerReason = 'hard_timeout_maker';
          } else if (timeoutIocAcceptable) {
            useSchemeB = true;
            triggerReason = 'hard_timeout';
          } else {
            if (!state.vacuumAlerted) {
              state.vacuumAlerted = true;
              this.onAlert(
                'fault',
                `【Aster 接针超时盘口真空保护】${latestPos.mode === 'shadow' ? '[影子] ' : ''}${latestPos.symbol} 超时但 Aster 盘口点差 ${Number.isFinite(astBboSpreadBps) ? astBboSpreadBps.toFixed(1) : '未知'} bps / Taker 价差 ${Number.isFinite(takerExitSpreadBps) ? takerExitSpreadBps.toFixed(1) : '未知'} bps，拒绝市价扫单，继续挂主动 Maker 等待回归`,
              );
            }
            if (timeoutElapsed < graceMs + vacuumExtendMs) {
              useSchemeB = false;
              aggressiveMaker = true;
              inVacuumExtended = true;
              triggerReason = 'vacuum_extended_maker';
            } else if (latestPos.mode === 'live') {
              if (state.makerOrder && !await this.cancelMakerOrder(state.makerOrder, config, signal)) return;
              this.escalateAttention(
                latestPos.id,
                `超时平仓遭遇 Aster 盘口真空（点差 ${Number.isFinite(astBboSpreadBps) ? astBboSpreadBps.toFixed(1) : '未知'} bps，Taker 价差 ${Number.isFinite(takerExitSpreadBps) ? takerExitSpreadBps.toFixed(1) : '未知'} bps），拒绝盲目扫单，请人工核对平仓`,
              );
              return;
            } else {
              useSchemeB = true;
              triggerReason = 'vacuum_timeout_close';
            }
          }
        }
      } else if (fundingIocExit) {
        useSchemeB = true;
        triggerReason = 'funding_exit';
      } else if (config.unwindMode === 'bilateral_ioc') {
        useSchemeB = true;
        triggerReason = takerExitSpreadBps <= config.exitTargetBps
          ? 'reverted_target'
          : takerReverted
            ? 'reverted_capture'
            : 'continuing';
      } else {
        const makerTimedOut = at - state.startedAt >= config.makerUnwindTimeoutSec * 1_000;
        const maxMakerTimeoutIocSpreadBps = targetExitSpreadBps + 10;
        if (makerTimedOut && reverted && iocBookHealthy && takerExitSpreadBps <= maxMakerTimeoutIocSpreadBps) {
          useSchemeB = true;
          triggerReason = 'maker_timeout_ioc';
        } else {
          useSchemeB = false;
          triggerReason = fundingMakerExit
            ? 'funding_maker_exit'
            : makerExitSpreadBps <= config.exitTargetBps
              ? 'reverted_target'
              : reverted
                ? 'reverted_capture'
                : 'continuing';
        }
      }

      state.lastTriggerReason = triggerReason;

      const allowedMakerSpreadBps = inVacuumExtended
        ? Math.max(targetExitSpreadBps, entrySpread > 0 ? entrySpread + 25 : 45)
        : hardTimeout
          ? Math.max(targetExitSpreadBps, entrySpread > 0 ? entrySpread + 15 : 35)
          : fundingMakerExit
            ? Math.max(targetExitSpreadBps, Math.min(fundingCostBps * 0.8, entrySpread > 0 ? entrySpread : 35))
            : targetExitSpreadBps;

      if (latestPos.mode === 'shadow') {
        if (!useSchemeB && astBid && astAsk) {
          await this.stepShadowMaker(
            latestPos, state, astBid, astAsk, astBidQty, astAskQty, binBid, binAsk,
            allowedMakerSpreadBps, aggressiveMaker, triggerReason,
            takerExitSpreadBps, makerExitSpreadBps, capturedRatio, holdMs,
            restDepth, config, signal,
          );
          return;
        }
        await this.executeShadowIoc(
          latestPos, state, astBid, astAsk, binBid, binAsk,
          triggerReason, takerExitSpreadBps, capturedRatio, holdMs,
          config, signal,
        );
        return;
      }

      if (!useSchemeB && astBid && astAsk) {
        await this.stepSchemeAMaker(latestPos, state, astBid, astAsk, astBidQty, astAskQty, binBid, binAsk, allowedMakerSpreadBps, aggressiveMaker, config, signal);
      } else {
        await this.executeSchemeBIoc(latestPos, state, astBid, astAsk, config, signal);
      }
    } finally {
      this.inFlightPositions.delete(pos.id);
    }
  }

  private async stepShadowMaker(
    pos: WickPositionRecord,
    state: ActiveUnwindState,
    astBid: string,
    astAsk: string,
    astBidQty: string | null,
    astAskQty: string | null,
    binBid: string,
    binAsk: string,
    allowedMakerSpreadBps: number,
    aggressive: boolean,
    triggerReason: string,
    takerExitSpreadBps: number,
    makerExitSpreadBps: number,
    capturedRatio: number,
    holdMs: number,
    restDepth: { bids: [string, string][]; asks: [string, string][] } | null,
    config: WickConfig,
    signal: AbortSignal,
  ): Promise<void> {
    const at = this.now();
    const curPos = this.store.getPosition(pos.id) ?? pos;
    const dustUsd = dustCloseThresholdUsd(curPos);
    const remainingAster = sub(curPos.asterQty, curPos.asterClosedQty);
    if (cmp(remainingAster, '0') <= 0 || (!isZero(curPos.asterClosedQty) && Number(remainingAster) * Number(curPos.asterAvgPrice) < dustUsd)) {
      if (state.makerOrder) await this.cancelMakerOrder(state.makerOrder, config, signal);
      const remBin = sub(curPos.binanceQty, curPos.binanceClosedQty);
      if (cmp(remBin, '0') > 0) {
        await this.hedger.executeBinanceUnwind(curPos.id, remBin, config, signal, at);
      }
      if (this.checkAndFinalizeClosed(curPos.id)) {
        this.recordShadowCloseEvent(curPos.id, triggerReason, at);
      }
      return;
    }

    let rules: { tickSize: string; commonQtyStep: string };
    try {
      rules = await this.resolveUnwindRules(curPos.symbol, signal);
    } catch {
      return;
    }

    const closeSide: 'buy' | 'sell' = curPos.direction === 'long_aster' ? 'sell' : 'buy';
    const qty = floorToStep(remainingAster, rules.commonQtyStep);
    if (isZero(qty)) {
      if (state.makerOrder) await this.cancelMakerOrder(state.makerOrder, config, signal);
      if (this.checkAndFinalizeClosed(curPos.id)) {
        this.recordShadowCloseEvent(curPos.id, triggerReason, at);
      }
      return;
    }

    const restingMaker = state.makerOrder ? (this.store.getOrder(state.makerOrder.clientOrderId) ?? state.makerOrder) : null;
    const restingActive = restingMaker && !isTerminalOrderStatus(restingMaker.status) ? restingMaker : null;
    const desiredPrice = computeMakerUnwindPrice({
      closeSide,
      astBid,
      astAsk,
      binBid,
      binAsk,
      tickSize: rules.tickSize,
      allowedMakerSpreadBps,
      aggressive,
      restingOrderPrice: restingActive?.price ?? null,
      restingOrderQty: restingActive ? sub(restingActive.qty, restingActive.filledQty) : null,
      astBidQty,
      astAskQty,
    });

    if (state.makerOrder) {
      const latestOrder = this.store.getOrder(state.makerOrder.clientOrderId);
      if (!latestOrder || isTerminalOrderStatus(latestOrder.status)) {
        this.untrackShadowMaker(curPos.symbol, state.makerOrder.clientOrderId);
        this.orderToPos.delete(state.makerOrder.clientOrderId);
        state.makerOrder = null;
      } else if (cmp(latestOrder.price, desiredPrice) !== 0 || cmp(latestOrder.qty, qty) !== 0) {
        if (at - state.lastRepriceAt >= MAKER_REPRICE_MS) {
          if (isZero(latestOrder.filledQty) && cmp(latestOrder.qty, qty) === 0) {
            await this.enqueueReport(curPos.id, async () => {
              const curOrd = this.store.getOrder(latestOrder.clientOrderId);
              if (!curOrd || isTerminalOrderStatus(curOrd.status) || !isZero(curOrd.filledQty)) return;
              const nowAt = this.now();
              const repriced: WickOrderRecord = {
                ...curOrd,
                price: desiredPrice,
                anchorPrice: closeSide === 'sell' ? astAsk : astBid,
                priceAt: nowAt,
                updatedAt: nowAt,
              };
              this.store.upsertOrder(repriced);
              if (state.makerOrder?.clientOrderId === curOrd.clientOrderId) {
                state.makerOrder = repriced;
                state.lastRepriceAt = nowAt;
              }
            });
          } else {
            await this.cancelMakerOrder(latestOrder, config, signal);
          }
        }
      }
    }

    if (!state.makerOrder) {
      const placed = await this.enqueueReport(curPos.id, async (): Promise<WickOrderRecord | null> => {
        const latest = this.store.getPosition(curPos.id);
        if (!latest || latest.status === 'closed' || latest.status === 'attention' || latest.status === 'hedging') return null;
        if (this.store.listOrdersForPosition(curPos.id).some(o => o.role === 'unwind' && !this.hasAccountedTerminal(o.clientOrderId))) {
          return null;
        }
        const rem = sub(latest.asterQty, latest.asterClosedQty);
        const placeQty = floorToStep(rem, rules.commonQtyStep);
        if (isZero(placeQty)) return null;
        const nowAt = this.now();
        const clientOrderId = makeUnwindOrderId();
        const rec: WickOrderRecord = {
          clientOrderId,
          exchangeOrderId: `shadow-${clientOrderId}`,
          mode: 'shadow',
          symbol: latest.symbol,
          role: 'unwind',
          orderType: 'GTX',
          tier: 0,
          side: closeSide,
          price: desiredPrice,
          qty: placeQty,
          filledQty: '0',
          accountedQty: '0',
          accountedNotional: '0',
          avgPrice: null,
          anchorPrice: closeSide === 'sell' ? astAsk : astBid,
          targetBps: 0,
          status: 'new',
          statusAt: nowAt,
          positionId: latest.id,
          createdAt: nowAt,
          updatedAt: nowAt,
          closedAt: null,
        };
        this.store.upsertOrder(rec);
        this.orderToPos.set(clientOrderId, latest.id);
        this.trackShadowMaker(latest.symbol, clientOrderId);
        state.makerOrder = rec;
        state.lastRepriceAt = nowAt;
        return rec;
      });

      if (placed && !state.shadowTriggerRecorded) {
        state.shadowTriggerRecorded = true;
        const exitSpreadNum = Number.isFinite(makerExitSpreadBps) ? Number(makerExitSpreadBps.toFixed(2)) : null;
        try {
          this.onRecordEvent?.({
            at,
            symbol: curPos.symbol,
            kind: 'shadow_unwind_trigger',
            side: closeSide,
            refId: curPos.id,
            price: placed.price,
            qty: placed.qty,
            spreadBps: exitSpreadNum,
            detail: {
              reason: triggerReason,
              direction: curPos.direction,
              entrySpreadBps: curPos.entrySpreadBps,
              capturedRatio: Number.isFinite(capturedRatio) ? Number(capturedRatio.toFixed(4)) : null,
              takerExitSpreadBps: Number.isFinite(takerExitSpreadBps) ? Number(takerExitSpreadBps.toFixed(2)) : null,
              makerExitSpreadBps: exitSpreadNum,
              holdMs,
              makerClose: true,
              astBid,
              astAsk,
              binBid,
              binAsk,
              astClosePx: placed.price,
              binClosePx: closeSide === 'sell' ? binAsk : binBid,
            },
          });
        } catch { /* recording must never affect unwinding */ }
      }
    }

    // REST fallback matching when Aster WS is absent/stale: sum opposite depth levels crossing our resting maker price.
    if (restDepth && state.makerOrder && !isTerminalOrderStatus(state.makerOrder.status)) {
      const maker = state.makerOrder;
      const levels = closeSide === 'buy' ? restDepth.asks : restDepth.bids;
      let crossedQty = '0';
      for (const [lvlPx, lvlQty] of levels) {
        const crosses = closeSide === 'buy' ? cmp(lvlPx, maker.price) <= 0 : cmp(lvlPx, maker.price) >= 0;
        if (!crosses) break;
        if (cmp(lvlQty, '0') > 0) crossedQty = add(crossedQty, lvlQty);
      }
      if (cmp(crossedQty, '0') > 0) {
        await this.applyShadowMakerFill(curPos.id, maker.clientOrderId, crossedQty, at, config, signal);
      }
    }
  }

  private async applyShadowMakerFill(
    positionId: string,
    clientOrderId: string,
    availableQty: string,
    triggerAt: number,
    config: WickConfig,
    signal: AbortSignal,
  ): Promise<void> {
    if (signal.aborted) return;
    await this.enqueueReport(positionId, async () => {
      if (signal.aborted) return;
      const order = this.store.getOrder(clientOrderId);
      const pos = this.store.getPosition(positionId);
      if (!order || order.mode !== 'shadow' || order.role !== 'unwind' || isTerminalOrderStatus(order.status)) {
        if (order) this.untrackShadowMaker(order.symbol, clientOrderId);
        return;
      }
      if (!pos || pos.status === 'closed' || pos.status === 'attention' || pos.status === 'hedging') return;

      const remOrder = sub(order.qty, order.filledQty);
      const remPos = sub(pos.asterQty, pos.asterClosedQty);
      const maxFill = min(remOrder, remPos);
      if (cmp(maxFill, '0') <= 0) return;

      const entry = this.getUniverseEntry(pos.symbol);
      const qtyStep = entry?.rules.commonQtyStep ?? this.ruleCache.get(pos.symbol)?.commonQtyStep;
      const rawFill = min(maxFill, availableQty);
      const fillQty = qtyStep ? floorToStep(rawFill, qtyStep) : rawFill;
      if (cmp(fillQty, '0') <= 0) return;
      // Ignore dust partial fills (< $5) unless this completes the remaining order quantity.
      if (cmp(fillQty, remOrder) < 0 && Number(mul(fillQty, order.price)) < 5) return;

      const at = this.now();
      const reportAt = Math.max(triggerAt, order.reportAt ?? 0, order.accountedAt ?? 0, at);
      const committed = this.store.tx(() => {
        const curOrd = this.store.getOrder(clientOrderId);
        const curPos = this.store.getPosition(positionId);
        if (!curOrd || isTerminalOrderStatus(curOrd.status) || !curPos ||
            curPos.status === 'closed' || curPos.status === 'attention' || curPos.status === 'hedging') {
          return null;
        }
        const curRemOrd = sub(curOrd.qty, curOrd.filledQty);
        const curRemPos = sub(curPos.asterQty, curPos.asterClosedQty);
        const effFill = min(fillQty, min(curRemOrd, curRemPos));
        if (cmp(effFill, '0') <= 0) return null;

        const newFilled = add(curOrd.filledQty, effFill);
        const newRemOrd = sub(curOrd.qty, newFilled);
        const newRemPos = sub(curRemPos, effFill);
        const isOrderFull = cmp(newRemOrd, '0') <= 0;
        const dustUsd = dustCloseThresholdUsd(curPos);
        const isDustComplete = !isOrderFull && Number(newRemPos) * Number(curPos.asterAvgPrice) < dustUsd;
        const nextStatus: WickOrderRecord['status'] = isOrderFull ? 'filled' : isDustComplete ? 'canceled' : 'partially-filled';
        const isTerminal = isOrderFull || isDustComplete;
        const nextOrd: WickOrderRecord = {
          ...curOrd,
          filledQty: newFilled,
          avgPrice: curOrd.price,
          reportAt,
          statusAt: reportAt,
          status: nextStatus,
          updatedAt: at,
          closedAt: isTerminal ? at : null,
        };
        this.store.upsertOrder(nextOrd);
        const change = this.store.claimOrderFill(curOrd, nextOrd.filledQty, nextOrd.avgPrice, reportAt);
        if (!change) return null;
        const total = accrueFill(curPos.asterClosedQty, curPos.asterCloseAvgPrice, curPos.asterCloseNotional, change.qty, change.notional);
        if (cmp(total.qty, curPos.asterQty) > 0) throw new Error('影子平仓累计成交量超出原仓位');
        this.store.upsertPosition({
          ...curPos,
          status: curPos.status === 'hedged' ? 'unwinding' : curPos.status,
          unwindingAt: curPos.unwindingAt ?? at,
          asterClosedQty: total.qty,
          asterCloseNotional: total.notional,
          asterCloseAvgPrice: total.avg,
          updatedAt: at,
        });
        return { isTerminal, nextOrd };
      });
      if (!committed) return;

      const state = this.active.get(positionId);
      const refreshedOrder = this.store.getOrder(clientOrderId) ?? committed.nextOrd;
      if (committed.isTerminal) {
        this.untrackShadowMaker(order.symbol, clientOrderId);
        this.orderToPos.delete(clientOrderId);
        if (state?.makerOrder?.clientOrderId === clientOrderId) state.makerOrder = null;
      } else if (state?.makerOrder?.clientOrderId === clientOrderId) {
        state.makerOrder = refreshedOrder;
      }

      const afterAster = this.store.getPosition(positionId);
      if (afterAster && afterAster.status !== 'closed' && afterAster.status !== 'attention') {
        const targetBinTotal = cmp(afterAster.asterClosedQty, afterAster.binanceQty) <= 0
          ? afterAster.asterClosedQty
          : afterAster.binanceQty;
        const gap = sub(targetBinTotal, afterAster.binanceClosedQty);
        if (cmp(gap, '0') > 0) {
          await this.hedger.executeBinanceUnwind(positionId, gap, config, signal, triggerAt);
        }
        const closeReason = state?.lastTriggerReason ?? 'maker_fill';
        if (this.checkAndFinalizeClosed(positionId)) {
          this.recordShadowCloseEvent(positionId, closeReason, at);
        }
      }
    });
  }

  private async executeShadowIoc(
    latestPos: WickPositionRecord,
    state: ActiveUnwindState,
    astBid: string | null,
    astAsk: string | null,
    binBid: string,
    binAsk: string,
    triggerReason: string,
    takerExitSpreadBps: number,
    capturedRatio: number,
    holdMs: number,
    config: WickConfig,
    signal: AbortSignal,
  ): Promise<void> {
    if (state.makerOrder && !await this.cancelMakerOrder(state.makerOrder, config, signal)) return;

    // Serialize through reportQueues so any in-flight WS applyShadowMakerFill (including async Binance hedge) completes first.
    await this.enqueueReport(latestPos.id, async () => {
      const at = this.now();
      const astClosePx = latestPos.direction === 'long_aster' ? (astBid ?? latestPos.asterAvgPrice) : (astAsk ?? latestPos.asterAvgPrice);
      const binClosePx = latestPos.direction === 'long_aster' ? binAsk : binBid;
      const updatedShadow = this.store.tx(() => {
        const cur = this.store.getPosition(latestPos.id);
        if (!cur || cur.status === 'closed' || cur.status === 'attention' || cur.status === 'hedging') return 'skip' as const;
        const remAster = sub(cur.asterQty, cur.asterClosedQty);
        const remBin = sub(cur.binanceQty, cur.binanceClosedQty);
        const hasRemAster = cmp(remAster, '0') > 0;
        const hasRemBin = cmp(remBin, '0') > 0;
        if (!hasRemAster && !hasRemBin) return 'already_closed' as const;

        let nextAsterClosed: { qty: string; notional: string | null | undefined; avg: string | null } = {
          qty: cur.asterClosedQty,
          notional: cur.asterCloseNotional,
          avg: cur.asterCloseAvgPrice,
        };
        if (hasRemAster) {
          const unwindOrderId = makeUnwindOrderId();
          const astDeltaNotional = mul(remAster, astClosePx);
          this.store.upsertOrder({
            clientOrderId: unwindOrderId,
            exchangeOrderId: `shadow-${unwindOrderId}`,
            mode: 'shadow',
            symbol: cur.symbol,
            role: 'unwind',
            orderType: 'IOC',
            tier: 0,
            side: cur.direction === 'long_aster' ? 'sell' : 'buy',
            price: astClosePx,
            qty: remAster,
            filledQty: remAster,
            accountedQty: remAster,
            accountedNotional: astDeltaNotional,
            avgPrice: astClosePx,
            anchorPrice: astClosePx,
            targetBps: 0,
            status: 'filled',
            statusAt: at,
            reportAt: at,
            accountedAt: at,
            positionId: cur.id,
            createdAt: at,
            updatedAt: at,
            closedAt: at,
          });
          nextAsterClosed = accrueFill(cur.asterClosedQty, cur.asterCloseAvgPrice, cur.asterCloseNotional, remAster, astDeltaNotional);
        }

        let nextBinClosed: { qty: string; notional: string | null | undefined; avg: string | null } = {
          qty: cur.binanceClosedQty,
          notional: cur.binanceCloseNotional,
          avg: cur.binanceCloseAvgPrice,
        };
        if (hasRemBin) {
          const binUnwindId = `${WICK_HEDGE_PREFIX}u1-${randomBytes(5).toString('hex')}`;
          const binDeltaNotional = mul(remBin, binClosePx);
          const binFeeUsd = (Number(binDeltaNotional) * BINANCE_TAKER_FEE_RATE).toFixed(4);
          this.store.insertHedge({
            clientOrderId: binUnwindId,
            positionId: cur.id,
            mode: 'shadow',
            role: 'unwind',
            attempt: 1,
            symbol: cur.symbol,
            side: cur.direction === 'long_aster' ? 'buy' : 'sell',
            orderType: 'LIMIT_IOC',
            limitPrice: binClosePx,
            qty: remBin,
            filledQty: remBin,
            accountedNotional: binDeltaNotional,
            avgPrice: binClosePx,
            feeUsd: binFeeUsd,
            status: 'filled',
            remoteId: `shadow-${binUnwindId}`,
            sentAt: at,
            ackAt: at,
            fillTriggerAt: at,
            error: null,
          });
          nextBinClosed = accrueFill(cur.binanceClosedQty, cur.binanceCloseAvgPrice, cur.binanceCloseNotional, remBin, binDeltaNotional);
        }

        this.store.upsertPosition({
          ...cur,
          status: 'unwinding',
          unwindingAt: cur.unwindingAt ?? at,
          asterClosedQty: nextAsterClosed.qty,
          asterCloseAvgPrice: nextAsterClosed.avg,
          asterCloseNotional: nextAsterClosed.notional,
          binanceClosedQty: nextBinClosed.qty,
          binanceCloseAvgPrice: nextBinClosed.avg,
          binanceCloseNotional: nextBinClosed.notional,
          updatedAt: at,
        });
        return 'closed_now' as const;
      });
      if (updatedShadow === 'closed_now') {
        const unwindSide: 'buy' | 'sell' = latestPos.direction === 'long_aster' ? 'sell' : 'buy';
        const exitSpreadNum = Number.isFinite(takerExitSpreadBps) ? Number(takerExitSpreadBps.toFixed(2)) : null;
        state.shadowTriggerRecorded = true;
        try {
          this.onRecordEvent?.({
            at,
            symbol: latestPos.symbol,
            kind: 'shadow_unwind_trigger',
            side: unwindSide,
            refId: latestPos.id,
            price: astClosePx,
            qty: latestPos.asterQty,
            spreadBps: exitSpreadNum,
            detail: {
              reason: triggerReason,
              direction: latestPos.direction,
              entrySpreadBps: latestPos.entrySpreadBps,
              capturedRatio: Number.isFinite(capturedRatio) ? Number(capturedRatio.toFixed(4)) : null,
              holdMs,
              makerClose: false,
              astBid,
              astAsk,
              binBid,
              binAsk,
              astClosePx,
              binClosePx,
            },
          });
        } catch { /* recording must never affect unwinding */ }
      }
      if (updatedShadow !== 'skip') {
        if (this.checkAndFinalizeClosed(latestPos.id)) {
          this.recordShadowCloseEvent(latestPos.id, triggerReason, at);
        }
      }
    });
  }

  private recordShadowCloseEvent(positionId: string, triggerReason: string, at: number): void {
    const finalPos = this.store.getPosition(positionId);
    if (!finalPos || finalPos.status !== 'closed') return;
    const unwindSide: 'buy' | 'sell' = finalPos.direction === 'long_aster' ? 'sell' : 'buy';
    const astClosePx = finalPos.asterCloseAvgPrice ?? finalPos.asterAvgPrice;
    const binClosePx = finalPos.binanceCloseAvgPrice ?? finalPos.binanceAvgPrice ?? finalPos.asterAvgPrice;
    const holdMs = (finalPos.closedAt ?? at) - finalPos.openedAt;
    try {
      this.onRecordEvent?.({
        at: finalPos.closedAt ?? at,
        symbol: finalPos.symbol,
        kind: 'shadow_close',
        side: unwindSide,
        refId: finalPos.id,
        price: astClosePx,
        qty: finalPos.asterQty,
        spreadBps: finalPos.exitSpreadBps,
        detail: {
          reason: triggerReason,
          direction: finalPos.direction,
          holdMs,
          entrySpreadBps: finalPos.entrySpreadBps,
          realizedPnlUsd: finalPos.realizedPnlUsd,
          feesUsd: finalPos.feesUsd,
          netPnlUsd: finalPos.netPnlUsd,
          astClosePx,
          binClosePx,
        },
      });
    } catch { /* recording must never affect unwinding */ }
  }

  /** Reconcile an `uncertain` Aster unwind order by origClientOrderId before allowing any retry (P0-2). */
  private async reconcileUncertainAsterOrder(
    positionId: string,
    symbol: string,
    clientOrderId: string,
    config: WickConfig,
    signal: AbortSignal,
    allowWorkingMaker: boolean,
  ): Promise<{ settled: boolean; report: LimitOrderReport | null }> {
    for (const delay of UNCERTAIN_ASTER_BACKOFF_MS) {
      if (signal.aborted) return { settled: false, report: null };
      await this.sleep(delay, signal);
      try {
        const rep = await this.aster.queryOrder(this.asterAccountId, symbol, clientOrderId, { signal });
        if (rep) {
          assertWickReport(rep, this.store.getOrder(clientOrderId), 'unwind', 'live');
          await this.handleAsterUnwindUpdate(rep, config, signal);
          if (isTerminalOrderStatus(rep.status)) {
            if (this.hasAccountedTerminal(clientOrderId)) return { settled: true, report: rep };
            continue; // A stale terminal below an already observed fill cannot release the order.
          }
          // Still open on venue -> cancel it if IOC/forced, or leave managed if maker
          if (!allowWorkingMaker) {
            const canceled = await this.aster.cancelOrder(this.asterAccountId, symbol, clientOrderId, {
              signal, beforeSend: () => undefined,
            }).catch(() => null);
            if (canceled && !('missing' in canceled) && canceled.clientOrderId === clientOrderId && canceled.symbol === symbol) {
              await this.handleAsterUnwindUpdate(canceled, config, signal);
              if (this.hasAccountedTerminal(clientOrderId)) return { settled: true, report: canceled };
            }
          } else {
            return { settled: true, report: rep };
          }
        }
      } catch { /* transient read error */ }
    }
    this.escalateAttention(positionId, `Aster 平仓委托 ${clientOrderId} 结果未知且核验超时，停止重试等待人工核对`);
    return { settled: false, report: null };
  }

  private async stepSchemeAMaker(
    pos: WickPositionRecord,
    state: ActiveUnwindState,
    astBid: string,
    astAsk: string,
    astBidQty: string | null,
    astAskQty: string | null,
    binBid: string,
    binAsk: string,
    allowedMakerSpreadBps: number,
    aggressive: boolean,
    config: WickConfig,
    signal: AbortSignal,
  ): Promise<void> {
    const at = this.now();
    const curPos = this.store.getPosition(pos.id) ?? pos;
    const remainingAster = sub(curPos.asterQty, curPos.asterClosedQty);
    if (cmp(remainingAster, '0') <= 0) {
      const remBin = sub(curPos.binanceQty, curPos.binanceClosedQty);
      if (cmp(remBin, '0') > 0) {
        await this.hedger.executeBinanceUnwind(pos.id, remBin, config, signal, at);
      }
      this.checkAndFinalizeClosed(pos.id);
      return;
    }

    let rules: { tickSize: string; commonQtyStep: string };
    try {
      rules = await this.resolveUnwindRules(pos.symbol, signal);
    } catch (error) {
      this.escalateAttention(pos.id, `平仓获取合约规则失败：${sanitizeErrorText(error)}`);
      return;
    }

    const closeSide: 'buy' | 'sell' = curPos.direction === 'long_aster' ? 'sell' : 'buy';
    const qty = floorToStep(remainingAster, rules.commonQtyStep);
    if (isZero(qty)) {
      if (state.makerOrder && !await this.cancelMakerOrder(state.makerOrder, config, signal)) return;
      if (!this.checkAndFinalizeClosed(pos.id)) this.escalateAttention(pos.id, '平仓余量低于双所共同步长，须核对两腿残余敞口');
      return;
    }

    const restingMaker = state.makerOrder ? (this.store.getOrder(state.makerOrder.clientOrderId) ?? state.makerOrder) : null;
    const restingActive = restingMaker && !isTerminalOrderStatus(restingMaker.status) ? restingMaker : null;
    const targetPrice = closeSide === 'sell' ? astAsk : astBid;
    const desiredPrice = computeMakerUnwindPrice({
      closeSide,
      astBid,
      astAsk,
      binBid,
      binAsk,
      tickSize: rules.tickSize,
      allowedMakerSpreadBps,
      aggressive,
      restingOrderPrice: restingActive?.price ?? null,
      restingOrderQty: restingActive ? sub(restingActive.qty, restingActive.filledQty) : null,
      astBidQty,
      astAskQty,
    });

    // If a previous maker order is `unknown`, reconcile it before doing anything else (P0-2)
    if (state.makerOrder && state.makerOrder.status === 'unknown') {
      const rec = await this.reconcileUncertainAsterOrder(pos.id, pos.symbol, state.makerOrder.clientOrderId, config, signal, true);
      if (!rec.settled || !rec.report || isTerminalOrderStatus(rec.report.status)) {
        if (rec.settled) state.makerOrder = null;
        return;
      }
    }

    // Reprice every 2s if resting order moved away from top of book: prefer in-place price-only modify when unfilled & qty unchanged.
    if (state.makerOrder) {
      if (cmp(state.makerOrder.price, desiredPrice) === 0 || at - state.lastRepriceAt < MAKER_REPRICE_MS) return;
      const maker = state.makerOrder;
      const canModify = this.aster.modifyLimit !== undefined
        && maker.mode === 'live'
        && maker.status === 'new'
        && isZero(maker.filledQty)
        && cmp(maker.qty, qty) === 0;
      if (canModify) {
        try {
          const rep = await this.aster.modifyLimit!(
            this.asterAccountId,
            {
              clientOrderId: maker.clientOrderId,
              symbol: curPos.symbol,
              side: closeSide,
              price: desiredPrice,
              quantity: maker.qty,
            },
            {
              signal,
              beforeSend: () => {
                const latest = this.store.getOrder(maker.clientOrderId);
                if (!latest || isTerminalOrderStatus(latest.status) || !isZero(latest.filledQty) || latest.status === 'unknown') {
                  throw new AsterOrderError('not-sent', '平仓挂单在改单发送前状态已变化', null);
                }
              },
            },
          );
          if ('missing' in rep) {
            const queried = await this.aster.queryOrder(this.asterAccountId, curPos.symbol, maker.clientOrderId, { signal }).catch(() => null);
            if (queried) {
              await this.handleAsterUnwindUpdate(queried, config, signal);
              const refreshed = this.store.getOrder(maker.clientOrderId);
              state.makerOrder = !refreshed || isTerminalOrderStatus(refreshed.status) ? null : refreshed;
              return;
            }
            const latest = this.store.getOrder(maker.clientOrderId) ?? maker;
            if (isTerminalOrderStatus(latest.status)) {
              state.makerOrder = null;
              return;
            }
            const unk = mergeOrderMonotonic(latest, { ...latest, status: 'unknown', updatedAt: this.now() });
            this.store.upsertOrder(unk);
            state.makerOrder = isTerminalOrderStatus(unk.status) ? null : unk;
            return;
          }
          // Route authoritative modify receipt through serialized reportQueues (never write closedAt before fill accounting).
          await this.handleAsterUnwindUpdate(rep, config, signal, false, { authoritativePrice: true, anchorPrice: targetPrice });
          const refreshed = this.store.getOrder(maker.clientOrderId);
          state.makerOrder = !refreshed || isTerminalOrderStatus(refreshed.status) ? null : refreshed;
          state.lastRepriceAt = this.now();
          return;
        } catch (error) {
          if (error instanceof VenueError && error.kind === 'not-sent') {
            // Request was never transmitted (e.g. concurrent WS fill/cancel aborted beforeSend or budget exhausted): never taint with `unknown`.
            const latest = this.store.getOrder(maker.clientOrderId);
            state.makerOrder = !latest || isTerminalOrderStatus(latest.status) ? null : latest;
            return;
          }
          if (error instanceof AsterOrderError && error.kind === 'rejected') {
            const latest = this.store.getOrder(maker.clientOrderId);
            if (!latest || isTerminalOrderStatus(latest.status)) {
              state.makerOrder = null;
              return;
            }
            await this.cancelMakerOrder(latest, config, signal);
            return;
          }
          const latest = this.store.getOrder(maker.clientOrderId) ?? maker;
          if (isTerminalOrderStatus(latest.status)) {
            state.makerOrder = null;
            return;
          }
          const unk = mergeOrderMonotonic(latest, { ...latest, status: 'unknown', updatedAt: this.now() });
          this.store.upsertOrder(unk);
          state.makerOrder = isTerminalOrderStatus(unk.status) ? null : unk;
          return;
        }
      }
      await this.cancelMakerOrder(state.makerOrder, config, signal);
      return; // Phase A -> Phase B
    }

    const clientOrderId = makeUnwindOrderId();
    const rec: WickOrderRecord = {
      clientOrderId,
      exchangeOrderId: null,
      mode: 'live',
      symbol: curPos.symbol,
      role: 'unwind',
      orderType: 'GTX',
      tier: 0,
      side: closeSide,
      price: desiredPrice,
      qty,
      filledQty: '0',
      accountedQty: '0',
      avgPrice: null,
      anchorPrice: targetPrice,
      targetBps: 0,
      status: 'new',
      positionId: curPos.id,
      createdAt: at,
      updatedAt: at,
      closedAt: null,
    };

    let persisted = false;
    try {
      const rep = await this.aster.placeLimit(
        this.asterAccountId,
        {
          clientOrderId,
          symbol: curPos.symbol,
          side: closeSide,
          positionSide: 'BOTH',
          timeInForce: 'GTX',
          reduceOnly: true,
          price: rec.price,
          quantity: qty,
        },
        {
          signal,
          beforeSend: () => {
            this.persistBeforeSend(rec, curPos.id);
            state.makerOrder = rec;
            state.lastRepriceAt = at;
            persisted = true;
          },
        },
      );
      assertWickReport(rep, this.store.getOrder(clientOrderId) ?? rec, 'unwind', 'live');
      await this.handleAsterUnwindUpdate(rep, config, signal);
    } catch (error) {
      if (error instanceof AsterOrderError && error.kind === 'rejected' && !this.store.getOrder(clientOrderId)?.exchangeOrderId) {
        if (persisted) {
          this.store.upsertOrder(mergeOrderMonotonic(this.store.getOrder(clientOrderId), {
            ...rec, status: 'rejected', updatedAt: this.now(), closedAt: this.now(),
          }));
        }
        state.makerOrder = null;
        this.orderToPos.delete(clientOrderId);
      } else if (persisted) {
        // Uncertain: DO NOT clear makerOrder — keep tracked as unknown until reconciled (P0-2)
        const unk: WickOrderRecord = { ...rec, status: 'unknown', updatedAt: this.now() };
        const merged = mergeOrderMonotonic(this.store.getOrder(clientOrderId), unk);
        this.store.upsertOrder(merged);
        state.makerOrder = isTerminalOrderStatus(merged.status) ? null : merged;
      }
    }
  }

  private async executeSchemeBIoc(
    pos: WickPositionRecord,
    state: ActiveUnwindState,
    astBid: string | null,
    astAsk: string | null,
    config: WickConfig,
    signal: AbortSignal,
  ): Promise<void> {
    if (state.makerOrder && !await this.cancelMakerOrder(state.makerOrder, config, signal)) return;

    let rules: { tickSize: string; commonQtyStep: string };
    try {
      rules = await this.resolveUnwindRules(pos.symbol, signal);
    } catch (error) {
      this.escalateAttention(pos.id, `强平获取合约规则失败：${sanitizeErrorText(error)}`);
      return;
    }

    const closeSide: 'buy' | 'sell' = pos.direction === 'long_aster' ? 'sell' : 'buy';
    // If Aster depth is unavailable during force close, skip limit IOC and go straight to MARKET (P1-5)
    const slips = astBid && astAsk ? [50, 120, -1] : [-1];

    for (const slip of slips) {
      const latest = this.store.getPosition(pos.id);
      if (!latest || latest.status === 'closed' || latest.status === 'attention') return;
      const remAster = sub(latest.asterQty, latest.asterClosedQty);
      const toClose = floorToStep(remAster, rules.commonQtyStep);
      if (isZero(toClose)) break;

      const clientOrderId = makeUnwindOrderId();
      const at = this.now();
      const refPrice = (closeSide === 'sell' ? astBid : astAsk) ?? latest.asterAvgPrice;
      const px = slip > 0
        ? priceAtOffsetBps(refPrice, closeSide === 'sell' ? -slip : slip, rules.tickSize, closeSide === 'sell' ? 'floor' : 'ceil')
        : refPrice;
      const rec: WickOrderRecord = {
        clientOrderId,
        exchangeOrderId: null,
        mode: 'live',
        symbol: latest.symbol,
        role: 'unwind',
        orderType: slip > 0 ? 'IOC' : 'MARKET',
        tier: 0,
        side: closeSide,
        price: px,
        qty: toClose,
        filledQty: '0',
        accountedQty: '0',
        avgPrice: null,
        anchorPrice: refPrice,
        targetBps: slip > 0 ? slip : 0,
        status: 'new',
        positionId: latest.id,
        createdAt: at,
        updatedAt: at,
        closedAt: null,
      };

      let persisted = false;
      try {
        const rep = slip > 0
          ? await this.aster.placeLimit(this.asterAccountId, {
              clientOrderId, symbol: latest.symbol, side: closeSide, positionSide: 'BOTH', timeInForce: 'IOC',
              reduceOnly: true, price: px, quantity: toClose,
            }, {
              signal,
              beforeSend: () => {
                this.persistBeforeSend(rec, latest.id);
                persisted = true;
              },
            })
          : await this.aster.placeMarket(this.asterAccountId, {
              clientOrderId, symbol: latest.symbol, side: closeSide, positionSide: 'BOTH', reduceOnly: true, quantity: toClose,
            }, {
              signal,
              beforeSend: () => {
                this.persistBeforeSend(rec, latest.id);
                persisted = true;
              },
            });

        assertWickReport(rep, this.store.getOrder(clientOrderId) ?? rec, 'unwind', 'live');
        // Unified transactional accounting + exact gap Binance follow (NO double accounting or double Binance unwind! P0-2)
        await this.handleAsterUnwindUpdate(rep, config, signal);
        if (!this.hasAccountedTerminal(clientOrderId)) {
          const verified = await this.reconcileUncertainAsterOrder(latest.id, latest.symbol, clientOrderId, config, signal, false);
          if (!verified.settled) return;
        }
      } catch (error) {
        if (error instanceof AsterOrderError && error.kind === 'rejected' && !this.store.getOrder(clientOrderId)?.exchangeOrderId) {
          if (persisted) {
            this.store.upsertOrder(mergeOrderMonotonic(this.store.getOrder(clientOrderId), {
              ...rec, status: 'rejected', updatedAt: this.now(), closedAt: this.now(),
            }));
          }
          if (slip === -1) {
            this.escalateAttention(latest.id, `Aster 市价强平被拒：${sanitizeErrorText(error)}`);
            return;
          }
          continue;
        }
        if (persisted) {
          // Uncertain Aster unwind: MUST reconcile via queryOrder before attempting next slip/market (P0-2)
          this.store.upsertOrder(mergeOrderMonotonic(this.store.getOrder(clientOrderId), {
            ...rec, status: 'unknown', updatedAt: this.now(),
          }));
          const recov = await this.reconcileUncertainAsterOrder(latest.id, latest.symbol, clientOrderId, config, signal, false);
          if (!recov.settled) return;
        } else if (slip === -1) {
          this.escalateAttention(latest.id, `Aster 强平未发送：${sanitizeErrorText(error)}`);
          return;
        }
      }
    }

    // Catch up any residual Binance gap if Aster was already closed earlier
    const finalPos = this.store.getPosition(pos.id);
    if (finalPos && finalPos.status !== 'closed' && finalPos.status !== 'attention') {
      const targetBin = cmp(finalPos.asterClosedQty, finalPos.binanceQty) <= 0 ? finalPos.asterClosedQty : finalPos.binanceQty;
      const binGap = sub(targetBin, finalPos.binanceClosedQty);
      if (cmp(binGap, '0') > 0) {
        const outcome = await this.hedger.executeBinanceUnwind(finalPos.id, binGap, config, signal, this.now());
        if (!outcome.ok) return;
      }
      this.checkAndFinalizeClosed(finalPos.id);
    }
  }

  private checkAndFinalizeClosed(positionId: string): boolean {
    const at = this.now();
    // Atomic re-check & finalize inside SQLite tx so concurrent callers never double-close or overwrite fresh fills (Round-2 P0-2b)
    const closed = this.store.tx((): WickPositionRecord | null => {
      const cur = this.store.getPosition(positionId);
      if (!cur || cur.status === 'closed' || cur.status === 'attention' || cur.status === 'hedging') return null;
      if (isZero(cur.asterClosedQty)) return null;
      const dustUsd = dustCloseThresholdUsd(cur);
      const remAstUsd = Math.max(0, Number(sub(cur.asterQty, cur.asterClosedQty))) * Number(cur.asterAvgPrice);
      const remBinUsd = Math.max(0, Number(sub(cur.binanceQty, cur.binanceClosedQty))) * Number(cur.binanceAvgPrice ?? cur.asterAvgPrice);
      if (remAstUsd >= dustUsd || remBinUsd >= dustUsd) return null;
      if (this.store.listOrdersForPosition(cur.id).some(o => o.role === 'unwind' && !this.hasAccountedTerminal(o.clientOrderId))) return null;
      if (this.store.listUnsettledHedges().some(h => h.positionId === cur.id)) return null;
      const pnl = pnlForPosition(this.store, cur);
      const next: WickPositionRecord = {
        ...cur,
        ...pnl,
        status: pnl.netPnlUsd === null ? 'attention' : 'closed',
        closedAt: pnl.netPnlUsd === null ? null : at,
        updatedAt: at,
      };
      this.store.upsertPosition(next);
      return next;
    });
    if (!closed) return false;
    if (closed.status === 'attention') {
      this.escalateAttention(positionId, closed.attentionReason!);
      return true;
    }
    this.clearActivePosition(positionId);
    try { this.onPositionClosed?.(closed); } catch { /* ignore */ }
    this.onAlert(
      'progress',
      `【Aster 接针平仓完成】${closed.mode === 'shadow' ? '[影子] ' : ''}${closed.symbol} 净盈亏 $${Number(closed.netPnlUsd ?? '0').toFixed(2)}（毛利 $${Number(closed.realizedPnlUsd ?? '0').toFixed(2)}，估算手续费 $${Number(closed.feesUsd ?? '0').toFixed(2)}，持仓 ${Math.round((at - closed.openedAt) / 1000)}s）`,
    );
    return true;
  }

  private escalateAttention(positionId: string, reason: string): void {
    const cur = this.store.getPosition(positionId);
    if (!cur) return;
    const safeReason = sanitizeErrorText(reason);
    this.store.upsertPosition({
      ...cur,
      status: 'attention', closedAt: null, netPnlUsd: null, feesUsd: null,
      attentionReason: safeReason,
      updatedAt: this.now(),
    });
    this.clearActivePosition(positionId);
    this.onHaltRequired(safeReason, positionId);
    this.onAlert('fault', `【Aster 接针平仓异常】${cur.symbol}：${safeReason}；已切换 halted，请人工核对两所仓位`);
  }
}
