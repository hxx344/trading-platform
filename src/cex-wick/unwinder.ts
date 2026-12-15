// Multi-venue mean-reversion and timeout unwinder for cex-wick (Gate & Bitget -> Binance).
// Enforces:
// - Synchronous per-position single-flight lock before any await (P0-2)
// - Single durable transactional fill accounting entry (`wick_orders.accounted_qty`) shared by WS & HTTP (P0-1/P0-2)
// - Bounded query verification on catch-venue `uncertain` unwind orders before retrying
// - Dynamic contract rule fallback via CatchVenueAdapter.limitRule + binance.instrument when symbol left universe
// - Day-1 shadow fidelity fix: shadow Maker unwind orders fill strictly on public trades (NEVER bookTicker/REST depth),
//   and shadow IOC unwind delegates the Binance close leg to WickHedger (honoring shadowHedgeDelayMs & shadowHedgeSlipBps).
import { ContractError } from '../contracts.ts';
import { anySignal } from '../any-signal.mjs';
import { VenueError, type VenueConnector } from '../connector.ts';
import { add, cmp, floorToStep, isZero, min, mul, sub } from '../decimal.ts';
import type { BinanceBookFeed } from './binance-feed.ts';
import type { WickHedger } from './hedger.ts';
import { pnlForPosition } from './pnl.ts';
import { assertWickReport, isTerminalOrderStatus, mergeOrderMonotonic } from './quoter.ts';
import type { WickStore } from './store.ts';
import {
  accrueFill,
  commonDecimalStep,
  diffBps,
  makeCatchClientOrderId,
  priceAtOffsetBps,
  sanitizeErrorText,
  venueSymbolKey,
  type CatchVenueId,
  type UniverseSymbolEntry,
  type VenueSymbolKey,
  type WickConfig,
  type WickOrderRecord,
  type WickPositionRecord,
  type WickRecordingEventInput,
} from './types.ts';
import {
  CatchVenueOrderError,
  type CatchVenueAdapter,
  type VenueBookTick,
  type VenueOrderReport,
  type VenueTrade,
} from './venues/types.ts';

export { computePositionPnl } from './pnl.ts';
const MAKER_REPRICE_MS = 2_000;
const REST_DEPTH_MIN_INTERVAL_MS = 1_000;
const UNCERTAIN_VENUE_BACKOFF_MS = [300, 1_000, 2_000, 4_000, 5_000];
const MAX_SHADOW_TRADE_CLOCK_SKEW_MS = 2_000;

export type UnwinderVenueApi = Pick<
  CatchVenueAdapter,
  'venue' | 'supportsInPlaceModify' | 'placeLimit' | 'placeMarket' | 'cancelOrder' | 'modifyLimit' | 'queryOrder' | 'limitRule' | 'depth'
>;

export interface UnwinderDeps {
  assertCredentialsIntact?: () => void;
  adapters: Partial<Record<CatchVenueId, UnwinderVenueApi>>;
  binance: Pick<VenueConnector, 'instrument'>;
  hedger: WickHedger;
  feed: BinanceBookFeed;
  getVenueBook?: (venue: CatchVenueId, symbol: string, maxAgeMs?: number) => VenueBookTick | null;
  store: WickStore;
  getUniverseEntry: (venue: CatchVenueId, symbol: string) => UniverseSymbolEntry | undefined;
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
  const openUsd = Number(pos.catchQty) * Number(pos.catchAvgPrice);
  return Number.isFinite(openUsd) && openUsd > 0 ? Math.min(15, openUsd * 0.1) : 15;
}

/**
 * Compute a guarded post-only GTX unwind price on the catch venue (Gate or Bitget).
 */
export function computeMakerUnwindPrice(params: {
  closeSide: 'buy' | 'sell';
  catchBid: string;
  catchAsk: string;
  binBid: string;
  binAsk: string;
  tickSize: string;
  allowedMakerSpreadBps: number;
  aggressive: boolean;
  restingOrderPrice?: string | null;
  restingOrderQty?: string | null;
  catchBidQty?: string | null;
  catchAskQty?: string | null;
}): string {
  const {
    closeSide, catchBid, catchAsk, binBid, binAsk, tickSize, allowedMakerSpreadBps, aggressive,
    restingOrderPrice, restingOrderQty, catchBidQty, catchAskQty,
  } = params;
  const catchBidSnap = priceAtOffsetBps(catchBid, 0, tickSize, 'floor');
  const catchAskSnap = priceAtOffsetBps(catchAsk, 0, tickSize, 'ceil');
  const catchBboSpreadBps = diffBps(catchAskSnap, catchBidSnap);
  const hasSpreadGap = cmp(sub(catchAskSnap, catchBidSnap), tickSize) > 0;

  if (closeSide === 'buy') {
    const ceilPx = priceAtOffsetBps(binBid, allowedMakerSpreadBps, tickSize, 'floor');
    const postOnlyMax = hasSpreadGap && cmp(sub(catchAskSnap, tickSize), catchBidSnap) >= 0
      ? sub(catchAskSnap, tickSize)
      : catchBidSnap;
    const maxAllowed = cmp(ceilPx, postOnlyMax) <= 0 ? ceilPx : postOnlyMax;
    const wideLagged = catchBboSpreadBps > 25 && diffBps(binBid, catchBidSnap) > 25;
    const fairPx = wideLagged ? priceAtOffsetBps(binBid, 0, tickSize, 'floor') : null;

    if (!aggressive) {
      let desired = min(catchBidSnap, maxAllowed);
      if (fairPx) {
        const improved = min(fairPx, maxAllowed);
        if (cmp(improved, desired) > 0) desired = improved;
      }
      return desired;
    }
    const restingSnap = restingOrderPrice ? priceAtOffsetBps(restingOrderPrice, 0, tickSize, 'floor') : null;
    const alreadyAhead = Boolean(restingSnap && cmp(restingSnap, catchBidSnap) > 0 && cmp(restingSnap, catchAskSnap) < 0);
    const atTopAlone = Boolean(
      restingSnap
      && cmp(restingSnap, catchBidSnap) === 0
      && (!catchBidQty || !restingOrderQty || cmp(catchBidQty, restingOrderQty) <= 0),
    );
    let leadPx = alreadyAhead
      ? restingSnap!
      : hasSpreadGap && !atTopAlone
        ? add(catchBidSnap, tickSize)
        : catchBidSnap;
    if (fairPx && cmp(fairPx, leadPx) > 0) leadPx = fairPx;
    return min(leadPx, maxAllowed);
  }

  const floorPx = priceAtOffsetBps(binAsk, -allowedMakerSpreadBps, tickSize, 'ceil');
  const postOnlyMin = hasSpreadGap && cmp(add(catchBidSnap, tickSize), catchAskSnap) <= 0
    ? add(catchBidSnap, tickSize)
    : catchAskSnap;
  const minAllowed = cmp(floorPx, postOnlyMin) >= 0 ? floorPx : postOnlyMin;
  const wideLagged = catchBboSpreadBps > 25 && diffBps(catchAskSnap, binAsk) > 25;
  const fairPx = wideLagged ? priceAtOffsetBps(binAsk, 0, tickSize, 'ceil') : null;

  if (!aggressive) {
    let desired = cmp(catchAskSnap, minAllowed) >= 0 ? catchAskSnap : minAllowed;
    if (fairPx) {
      const improved = cmp(fairPx, minAllowed) >= 0 ? fairPx : minAllowed;
      if (cmp(improved, desired) < 0) desired = improved;
    }
    return desired;
  }
  const restingSnap = restingOrderPrice ? priceAtOffsetBps(restingOrderPrice, 0, tickSize, 'ceil') : null;
  const alreadyAhead = Boolean(restingSnap && cmp(restingSnap, catchAskSnap) < 0 && cmp(restingSnap, catchBidSnap) > 0);
  const atTopAlone = Boolean(
    restingSnap
    && cmp(restingSnap, catchAskSnap) === 0
    && (!catchAskQty || !restingOrderQty || cmp(catchAskQty, restingOrderQty) <= 0),
  );
  let leadPx = alreadyAhead
    ? restingSnap!
    : hasSpreadGap && !atTopAlone && cmp(sub(catchAskSnap, tickSize), '0') > 0
      ? sub(catchAskSnap, tickSize)
      : catchAskSnap;
  if (fairPx && cmp(fairPx, leadPx) < 0) leadPx = fairPx;
  return cmp(leadPx, minAllowed) >= 0 ? leadPx : minAllowed;
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) return Promise.resolve();
  return new Promise(resolve => {
    const sig = anySignal([signal], ms);
    sig.addEventListener('abort', () => resolve(), { once: true });
  });
}

export class WickUnwinder {
  private readonly assertCredentialsIntact?: () => void;
  private readonly adapters: Partial<Record<CatchVenueId, UnwinderVenueApi>>;
  private readonly binance: Pick<VenueConnector, 'instrument'>;
  private readonly hedger: WickHedger;
  private readonly feed: BinanceBookFeed;
  private readonly getVenueBook?: (venue: CatchVenueId, symbol: string, maxAgeMs?: number) => VenueBookTick | null;
  private readonly store: WickStore;
  private readonly getUniverseEntry: (venue: CatchVenueId, symbol: string) => UniverseSymbolEntry | undefined;
  private readonly onPositionClosed?: (pos: WickPositionRecord) => void;
  private readonly onRecordEvent?: (ev: WickRecordingEventInput) => void;
  private readonly onHaltRequired: (reason: string, positionId: string) => void;
  private readonly onAlert: (category: 'fault' | 'progress', text: string) => void;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;

  private readonly active = new Map<string, ActiveUnwindState>();
  private readonly inFlightPositions = new Set<string>();
  private readonly canceling = new Map<string, string | null>(); // 原单号 → 仓位，含停机首轮全撤
  private readonly lastLiveAttempt = new Map<string, number>();
  private readonly reportQueues = new Map<string, Promise<unknown>>();
  private readonly heldLiveSymbols = new Set<string>();
  private readonly orderToPos = new Map<string, string>();
  private readonly shadowMakerByKey = new Map<VenueSymbolKey, Set<string>>();
  private readonly ruleCache = new Map<VenueSymbolKey, { tickSize: string; commonQtyStep: string }>();
  private readonly restDepthCache = new Map<VenueSymbolKey, { bid: string; ask: string; bids: [string, string][]; asks: [string, string][]; at: number }>();

  constructor(deps: UnwinderDeps) {
    this.assertCredentialsIntact = deps.assertCredentialsIntact;
    this.adapters = deps.adapters;
    this.binance = deps.binance;
    this.hedger = deps.hedger;
    this.feed = deps.feed;
    this.getVenueBook = deps.getVenueBook;
    this.store = deps.store;
    this.getUniverseEntry = deps.getUniverseEntry;
    this.onPositionClosed = deps.onPositionClosed;
    this.onRecordEvent = deps.onRecordEvent;
    this.onHaltRequired = deps.onHaltRequired;
    this.onAlert = deps.onAlert;
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? defaultSleep;
  }

  holdLiveUnwinds(symbols: Iterable<string>): void {
    for (const symbol of symbols) this.heldLiveSymbols.add(symbol);
  }

  async finishLiveVerification(symbol: string, matched: boolean, config: WickConfig, signal: AbortSignal): Promise<void> {
    this.heldLiveSymbols.delete(symbol);
    if (!matched) return; // 核对失败的旧仓已原子转入 attention。
    for (const pos of this.store.listActivePositions('live')) {
      if (pos.symbol !== symbol || signal.aborted) continue;
      await this.enqueueReport(pos.id, () => this.settleLiveUnwind(pos.id, config, signal, this.now()));
    }
  }

  async tick(config: WickConfig, signal: AbortSignal): Promise<void> {
    const positions = this.store.listActivePositions();
    if (positions.length === 0) return;
    await Promise.allSettled(positions.map(pos => {
      if (signal.aborted || pos.status === 'hedging' || pos.status === 'attention' || pos.status === 'closed') return Promise.resolve();
      return this.evaluatePosition(pos, config, signal, false);
    }));
  }

  /** 只在本地发送点调用。外部成交、重复回报、查单均不能续期。 */
  recordLiveAttempt(clientOrderId: string): void {
    this.lastLiveAttempt.set(clientOrderId, this.now());
  }

  /** 停机时按账本逐单处理，包含撤单失败后已不在 active 里的 maker。 */
  async sweepHaltedOrder(clientOrderId: string, config: WickConfig, signal: AbortSignal, cooldownMs: number): Promise<void> {
    if (this.canceling.has(clientOrderId)) return;
    const latest = this.store.getOrder(clientOrderId);
    if (!latest || latest.closedAt !== null || latest.mode !== 'live' || latest.role !== 'unwind') return;
    const { positionId } = latest;
    if (positionId && this.inFlightPositions.has(positionId)) return;
    const elapsed = this.now() - (this.lastLiveAttempt.get(clientOrderId) ?? latest.createdAt);
    if (elapsed >= 0 && elapsed < cooldownMs) return;
    // 同步占用仓位，防止异步准备撤单时又受理人工强平或归档。
    if (positionId) this.inFlightPositions.add(positionId);
    try {
      const tracked = !!positionId && this.active.get(positionId)?.makerOrder?.clientOrderId === clientOrderId;
      await this.cancelMakerOrder(latest, config, signal, tracked);
    } finally {
      if (positionId) this.inFlightPositions.delete(positionId);
    }
  }

  private isCancelingPosition(positionId: string): boolean {
    for (const id of this.canceling.values()) if (id === positionId) return true;
    return false;
  }

  async forceUnwind(positionId: string, config: WickConfig, signal: AbortSignal): Promise<WickPositionRecord> {
    const pos = this.store.getPosition(positionId);
    if (!pos) throw new Error('仓位不存在');
    if (pos.status === 'closed') return pos;
    if (pos.status === 'attention') throw new Error('待人工核对仓位不能直接强平，请先确认或使用人工归档');
    if (pos.mode === 'live' && this.heldLiveSymbols.has(pos.symbol)) {
      throw new ContractError(409, 'unwind_busy', '正在核对 Binance 双向持仓，暂不能强平');
    }
    if (pos.status === 'hedging') throw new Error('对冲腿仍在执行中，暂不能强平，请等待对冲完成后再试');
    if (this.inFlightPositions.has(positionId) || this.isCancelingPosition(positionId)) {
      throw new ContractError(409, 'unwind_busy', '原仓位正在评估或撤单，本次强平尚未受理，可用同一请求编号重试');
    }
    await this.evaluatePosition(pos, config, signal, true);
    const updated = this.store.getPosition(positionId);
    if (!updated || updated.status === 'hedged' || updated.status === 'hedging') {
      throw new ContractError(409, 'unwind_busy', '仓位状态已变化，本次强平尚未受理，可用同一请求编号重试');
    }
    return updated;
  }

  dismissAttention(positionId: string, note: string): WickPositionRecord {
    if (this.inFlightPositions.has(positionId)) {
      throw new ContractError(409, 'unwind_busy', '原仓位正在执行平仓或对冲检查，请稍候再试');
    }
    const at = this.now();
    const safeNote = sanitizeErrorText(note, 100) || '已确认结清';
    const closed = this.store.tx(() => {
      const pos = this.store.getPosition(positionId);
      if (!pos) throw new Error('仓位不存在');
      if (pos.status !== 'attention') throw new Error('只有待人工核对（attention）状态的仓位可以归档');

      for (const h of this.store.listHedgesForPosition(pos.id)) {
        if (h.status === 'inflight' || h.status === 'unknown') {
          this.store.updateHedge({
            ...h,
            status: isZero(h.filledQty) ? 'canceled' : 'filled',
            ackAt: h.ackAt ?? at,
            error: `人工核对归档终结：${safeNote}`,
          });
        }
      }

      for (const o of this.store.listOrdersForPosition(pos.id)) {
        this.lastLiveAttempt.delete(o.clientOrderId);
        this.orderToPos.delete(o.clientOrderId);
        this.untrackShadowMaker(venueSymbolKey(pos.venue, pos.symbol), o.clientOrderId);
        if (!isTerminalOrderStatus(o.status) || o.closedAt === null) {
          this.store.upsertOrder({
            ...o,
            status: isZero(o.filledQty) ? 'canceled' : 'filled',
            updatedAt: at,
            closedAt: o.closedAt ?? at,
          });
        }
        const reportedNotional = o.avgPrice ? mul(o.filledQty, o.avgPrice) : null;
        if (
          cmp(o.filledQty, o.accountedQty) !== 0
          || (reportedNotional !== null && (o.accountedNotional == null || cmp(reportedNotional, o.accountedNotional) !== 0))
        ) {
          this.store.settleOrderAccounting(
            o.clientOrderId,
            o.filledQty,
            isZero(o.filledQty) ? '0' : reportedNotional,
            o.accountedAt ?? o.reportAt ?? at,
          );
        }
      }

      const next: WickPositionRecord = {
        ...pos,
        status: 'closed',
        closedAt: at,
        updatedAt: at,
        netPnlUsd: null,
        attentionReason: `${pos.attentionReason ?? ''} | 人工核对归档：${safeNote}`.trim(),
      };
      this.store.upsertPosition(next);
      return next;
    });
    this.clearActivePosition(positionId);
    return closed;
  }

  /** Close remaining active shadow positions cleanly when shadow session stops. */
  closeShadowPositionsOnStop(): number {
    const openShadow = this.store.listActivePositions('shadow');
    if (openShadow.length === 0) return 0;
    const at = this.now();
    this.store.tx(() => {
      for (const pos of openShadow) {
        for (const o of this.store.listOrdersForPosition(pos.id)) {
          if (o.mode !== 'shadow') continue;
          this.orderToPos.delete(o.clientOrderId);
          this.untrackShadowMaker(venueSymbolKey(pos.venue, pos.symbol), o.clientOrderId);
          if (!isTerminalOrderStatus(o.status) || o.closedAt === null) {
            this.store.upsertOrder({
              ...o,
              status: isZero(o.filledQty) ? 'canceled' : 'filled',
              updatedAt: at,
              closedAt: o.closedAt ?? at,
            });
          }
          const reportedNotional = o.avgPrice ? mul(o.filledQty, o.avgPrice) : null;
          if (
            cmp(o.filledQty, o.accountedQty) !== 0
            || (reportedNotional !== null && (o.accountedNotional == null || cmp(reportedNotional, o.accountedNotional) !== 0))
          ) {
            this.store.settleOrderAccounting(
              o.clientOrderId,
              o.filledQty,
              isZero(o.filledQty) ? '0' : reportedNotional,
              o.accountedAt ?? o.reportAt ?? at,
            );
          }
        }
        const computedPnl = cmp(pos.catchClosedQty, '0') > 0 ? pnlForPosition(this.store, pos) : null;
        const hasValidPnl = computedPnl !== null && computedPnl.netPnlUsd !== null;
        const closed: WickPositionRecord = {
          ...pos,
          ...(hasValidPnl ? computedPnl : { realizedPnlUsd: null, feesUsd: null, netPnlUsd: null }),
          status: 'closed',
          closedAt: at,
          updatedAt: at,
          attentionReason: `${pos.attentionReason ? `${pos.attentionReason} | ` : ''}影子观测停止自动结束`.trim(),
        };
        this.store.upsertPosition(closed);
        this.clearActivePosition(pos.id);
      }
    });
    return openShadow.length;
  }

  /**
   * Handle catch-venue public trade frames for resting shadow maker unwind orders.
   * Day-1 fidelity fix: ONLY real public trades fill resting shadow maker unwind orders.
   */
  handleShadowVenueTrade(trade: VenueTrade, config: WickConfig, signal: AbortSignal): void {
    const vKey = venueSymbolKey(trade.venue, trade.symbol);
    const ids = this.shadowMakerByKey.get(vKey);
    if (!ids || ids.size === 0 || signal.aborted) return;
    if (!trade.qty || cmp(trade.qty, '0') <= 0) return;
    const at = this.now();
    for (const clientOrderId of [...ids]) {
      const posId = this.orderToPos.get(clientOrderId);
      const order = this.store.getOrder(clientOrderId);
      if (!posId || !order || order.venue !== trade.venue || order.mode !== 'shadow' || order.role !== 'unwind' || isTerminalOrderStatus(order.status)) {
        this.untrackShadowMaker(vKey, clientOrderId);
        continue;
      }
      if (trade.receivedAt < order.createdAt) continue;
      if (trade.tradeTime > 0 && trade.tradeTime < order.createdAt - MAX_SHADOW_TRADE_CLOCK_SKEW_MS) continue;
      const priceCmp = cmp(trade.price, order.price);
      const hit = order.side === 'buy'
        ? priceCmp < 0 || (priceCmp === 0 && trade.isBuyerMaker !== false)
        : priceCmp > 0 || (priceCmp === 0 && trade.isBuyerMaker !== true);
      if (!hit) continue;
      void this.applyShadowMakerFill(posId, clientOrderId, trade.qty, trade.tradeTime || at, config, signal).catch(() => undefined);
    }
  }

  private trackShadowMaker(vKey: VenueSymbolKey, clientOrderId: string): void {
    let set = this.shadowMakerByKey.get(vKey);
    if (!set) {
      set = new Set<string>();
      this.shadowMakerByKey.set(vKey, set);
    }
    set.add(clientOrderId);
  }

  private untrackShadowMaker(vKey: VenueSymbolKey, clientOrderId: string): void {
    const set = this.shadowMakerByKey.get(vKey);
    if (!set) return;
    set.delete(clientOrderId);
    if (set.size === 0) this.shadowMakerByKey.delete(vKey);
  }

  private clearActivePosition(positionId: string): void {
    const prev = this.active.get(positionId);
    if (prev?.makerOrder) {
      this.untrackShadowMaker(venueSymbolKey(prev.makerOrder.venue, prev.makerOrder.symbol), prev.makerOrder.clientOrderId);
      this.orderToPos.delete(prev.makerOrder.clientOrderId);
    }
    this.active.delete(positionId);
  }

  async handleVenueUnwindUpdate(
    venue: CatchVenueId,
    report: VenueOrderReport,
    config: WickConfig,
    signal: AbortSignal,
    storedFill = false,
    modifyMeta?: { authoritativePrice?: boolean; anchorPrice?: string },
  ): Promise<string> {
    const prior = this.store.getOrder(report.clientOrderId);
    const positionId = this.orderToPos.get(report.clientOrderId) ?? prior?.positionId;
    try { assertWickReport(report, prior, venue, 'unwind', 'live'); }
    catch {
      const reason = `${venue.toUpperCase()} 平仓原单 ${report.clientOrderId} 回报身份不符，请核对`;
      if (positionId && this.store.getPosition(positionId)?.status !== 'closed') this.escalateAttention(positionId, reason);
      else this.onHaltRequired(reason, report.clientOrderId);
      return Promise.resolve('0');
    }
    if (!positionId) {
      const merged = mergeOrderMonotonic(prior, {
        clientOrderId: report.clientOrderId,
        exchangeOrderId: report.orderId,
        venue,
        mode: 'live',
        role: 'unwind',
        symbol: report.symbol,
        side: report.side,
        tier: 0,
        price: report.price ?? '0',
        qty: report.quantity,
        filledQty: report.filledQuantity,
        avgPrice: report.averagePrice,
        feeUsd: report.feeUsd ?? prior?.feeUsd ?? null,
        reportAt: report.updateTime,
        anchorPrice: report.price ?? '0',
        targetBps: 0,
        positionId: null,
        status: isZero(report.filledQuantity) ? report.status : 'unknown',
        createdAt: prior?.createdAt ?? this.now(),
        updatedAt: this.now(),
        closedAt: isZero(report.filledQuantity) && isTerminalOrderStatus(report.status) ? this.now() : null,
      });
      this.store.upsertOrder(merged);
      if (merged.closedAt !== null) this.lastLiveAttempt.delete(report.clientOrderId);
      if (!isZero(report.filledQuantity)) this.onHaltRequired(`${venue.toUpperCase()} 平仓成交 ${report.clientOrderId} 找不到关联仓位`, report.clientOrderId);
      return Promise.resolve('0');
    }
    return this.enqueueReport(positionId, () => this.applyUnwindReportInternal(venue, positionId, report, config, signal, storedFill, modifyMeta));
  }

  async cancelAllMakerUnwinds(signal: AbortSignal, config: WickConfig): Promise<void> {
    for (const state of this.active.values()) {
      if (state.makerOrder && !this.canceling.has(state.makerOrder.clientOrderId)) {
        await this.cancelMakerOrder(state.makerOrder, config, signal);
      }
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
    this.assertCredentialsIntact?.();
    const position = this.store.getPosition(positionId);
    if (this.reportQueues.has(positionId) || !position || (position.status !== 'unwinding' && position.status !== 'hedged') ||
        cmp(sub(position.catchQty, position.catchClosedQty), order.qty) < 0 ||
        this.store.listOrdersForPosition(positionId).some(original => original.role === 'unwind' && !this.hasAccountedTerminal(original.clientOrderId))) {
      throw new Error('平仓原单状态或剩余数量已变化，须先核对原单');
    }
    // 规则加载和校时可能耗时，落库时以实际发送点计时，重启后仍能识别新单。
    order.createdAt = order.updatedAt = this.now();
    this.store.upsertOrder(order);
    this.orderToPos.set(order.clientOrderId, positionId);
  }

  private async cancelMakerOrder(order: WickOrderRecord, config: WickConfig, signal: AbortSignal, escalate = true): Promise<boolean> {
    if (order.mode === 'shadow') {
      if (!order.positionId) return true;
      return this.enqueueReport(order.positionId, async () => {
        const current = this.store.getOrder(order.clientOrderId);
        this.untrackShadowMaker(venueSymbolKey(order.venue, order.symbol), order.clientOrderId);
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
    const adapter = this.adapters[order.venue];
    if (!adapter) {
      if (escalate && !signal.aborted && order.positionId) this.escalateAttention(order.positionId, `缺少 ${order.venue.toUpperCase()} 执行适配器，无法撤除平仓挂单 ${order.clientOrderId}`);
      return false;
    }
    // 评估等待规则或盘口期间也可能开始全撤，不能将这种竞争当成已受理强平。
    if (this.canceling.has(order.clientOrderId)) {
      throw new ContractError(409, 'unwind_busy', '平仓原单正在撤销，本次强平尚未受理，可用同一请求编号重试');
    }
    this.canceling.set(order.clientOrderId, order.positionId);
    try {
      const result = await adapter.cancelOrder(order.symbol, order.clientOrderId, {
        signal,
        orderId: order.exchangeOrderId,
        urgent: true,
        beforeSend: () => {
          this.assertCredentialsIntact?.();
          const current = this.store.getOrder(order.clientOrderId)!;
          if (current.closedAt !== null) throw new Error('平仓原单已结束');
          this.recordLiveAttempt(order.clientOrderId);
          if (current.statusAt == null && !isTerminalOrderStatus(current.status) && current.status !== 'unknown') {
            this.store.upsertOrder({ ...current, status: 'canceling', statusAt: null, updatedAt: this.now() });
          }
        },
      });
      const report = 'missing' in result
        ? await adapter.queryOrder(order.symbol, order.clientOrderId, { signal, orderId: order.exchangeOrderId })
        : result;
      if (report?.clientOrderId === order.clientOrderId) await this.handleVenueUnwindUpdate(order.venue, report, config, signal);
    } catch (error) {
      if (!escalate) throw error; // 遗留单由巡检汇总记录失败，不重复转人工。
    } finally {
      this.canceling.delete(order.clientOrderId);
    }
    if (this.hasAccountedTerminal(order.clientOrderId)) return true;
    if (escalate && !signal.aborted && order.positionId) {
      this.escalateAttention(order.positionId, `${order.venue.toUpperCase()} 平仓撤单 ${order.clientOrderId} 未获终态及成交确认，请核对原单`);
    }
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
    venue: CatchVenueId,
    positionId: string,
    report: VenueOrderReport,
    config: WickConfig,
    signal: AbortSignal,
    storedFill: boolean,
    modifyMeta?: { authoritativePrice?: boolean; anchorPrice?: string },
  ): Promise<string> {
    const at = this.now();
    const existing = this.store.getOrder(report.clientOrderId);
    if (!existing || existing.venue !== venue || existing.role !== 'unwind' || existing.positionId !== positionId) return '0';
    try { assertWickReport(report, existing, venue, 'unwind', 'live'); }
    catch {
      const reason = `${venue.toUpperCase()} 平仓原单 ${report.clientOrderId} 回报身份不符`;
      if (this.store.getPosition(positionId)?.status === 'closed') this.onHaltRequired(reason, positionId);
      else this.escalateAttention(positionId, reason);
      return '0';
    }
    const merged = storedFill
      ? { ...existing, closedAt: isTerminalOrderStatus(existing.status) ? existing.closedAt ?? at : null }
      : mergeOrderMonotonic(
          existing,
          {
            ...existing,
            exchangeOrderId: report.orderId || existing.exchangeOrderId,
            price: report.price ?? existing.price,
            anchorPrice: modifyMeta?.anchorPrice ?? existing.anchorPrice,
            priceAt: report.updateTime,
            filledQty: report.filledQuantity,
            avgPrice: report.averagePrice,
            feeUsd: report.feeUsd ?? existing.feeUsd ?? null,
            reportAt: report.updateTime,
            statusAt: report.updateTime,
            status: report.status,
            updatedAt: at,
            closedAt: isTerminalOrderStatus(report.status) ? at : null,
          },
          modifyMeta?.authoritativePrice ? { authoritativePrice: true } : undefined,
        );
    const priorFee = existing.feeUsd ?? null;
    const feeChanged = !storedFill && priorFee !== (merged.feeUsd ?? null);
    let delta;
    try {
      this.store.upsertOrder({ ...merged, closedAt: isTerminalOrderStatus(merged.status) ? existing.closedAt : null });
      delta = this.store.tx(() => {
        this.store.upsertOrder(merged);
        const change = this.store.claimOrderFill(existing, merged.filledQty, merged.avgPrice, merged.reportAt ?? report.updateTime);
        if (!change) {
          if (feeChanged) {
            const cur = this.store.getPosition(positionId);
            if (cur && cur.status === 'closed' && cur.netPnlUsd !== null) {
              this.store.upsertPosition({ ...cur, ...pnlForPosition(this.store, cur), updatedAt: at });
            }
          }
          return null;
        }
        const cur = this.store.getPosition(positionId);
        if (!cur) throw new Error('平仓委托的关联仓位缺失');
        const total = accrueFill(cur.catchClosedQty, cur.catchCloseAvgPrice, cur.catchCloseNotional, change.qty, change.notional);
        if (cmp(total.qty, cur.catchQty) > 0) throw new Error('累计平仓量超出原仓位');
        const next: WickPositionRecord = {
          ...cur,
          status: cur.status === 'hedged' ? 'unwinding' : cur.status,
          unwindingAt: cur.unwindingAt ?? at,
          updatedAt: at,
          catchClosedQty: total.qty,
          catchCloseNotional: total.notional,
          catchCloseAvgPrice: total.avg,
        };
        if (cur.status === 'closed' && cur.netPnlUsd !== null) Object.assign(next, pnlForPosition(this.store, next));
        this.store.upsertPosition(next);
        return change;
      });
    } catch (error) {
      const reason = `${venue.toUpperCase()} 平仓原单 ${report.clientOrderId} 待核对：${sanitizeErrorText(error)}`;
      if (this.store.getPosition(positionId)?.status === 'closed' && cmp(existing.accountedQty, report.filledQuantity) === 0) {
        this.onHaltRequired(reason, positionId);
      } else {
        this.escalateAttention(positionId, reason);
      }
      return '0';
    }

    const state = this.active.get(positionId);
    if (isTerminalOrderStatus(merged.status)) {
      this.lastLiveAttempt.delete(report.clientOrderId);
      this.orderToPos.delete(report.clientOrderId);
    }
    if (state?.makerOrder?.clientOrderId === report.clientOrderId) {
      state.makerOrder = isTerminalOrderStatus(merged.status) ? null : merged;
    }
    const updated = this.store.getPosition(positionId);
    if (updated?.status === 'closed') {
      if ((delta || feeChanged) && updated.netPnlUsd !== null) this.onPositionClosed?.(updated);
      return delta?.qty ?? '0';
    }
    if (!delta && !isTerminalOrderStatus(merged.status)) return '0';

    await this.settleLiveUnwind(positionId, config, signal, report.tradeTime ?? at);
    return delta?.qty ?? '0';
  }

  private async settleLiveUnwind(positionId: string, config: WickConfig, signal: AbortSignal, triggerAt: number): Promise<void> {
    const afterCatch = this.store.getPosition(positionId);
    if (afterCatch && afterCatch.status !== 'closed' && afterCatch.status !== 'attention' && !this.heldLiveSymbols.has(afterCatch.symbol)) {
      const targetBinTotal = cmp(afterCatch.catchClosedQty, afterCatch.binanceQty) <= 0
        ? afterCatch.catchClosedQty
        : afterCatch.binanceQty;
      const gap = sub(targetBinTotal, afterCatch.binanceClosedQty);
      if (cmp(gap, '0') > 0) {
        await this.hedger.executeBinanceUnwind(positionId, gap, config, signal, triggerAt);
      }
      this.checkAndFinalizeClosed(positionId);
    }
  }

  private async resolveUnwindRules(venue: CatchVenueId, symbol: string, signal: AbortSignal): Promise<{ tickSize: string; commonQtyStep: string }> {
    const entry = this.getUniverseEntry(venue, symbol);
    if (entry) return { tickSize: entry.rules.catchTickSize, commonQtyStep: entry.rules.commonQtyStep };
    const vKey = venueSymbolKey(venue, symbol);
    const cached = this.ruleCache.get(vKey);
    if (cached) return cached;
    const adapter = this.adapters[venue];
    if (!adapter) throw new Error(`缺少 ${venue.toUpperCase()} 适配器以读取合约规则`);
    const [catchRule, bnInst] = await Promise.all([
      adapter.limitRule(symbol, { signal }),
      this.binance.instrument(symbol, { signal }),
    ]);
    const resolved = {
      tickSize: catchRule.tickSize,
      commonQtyStep: commonDecimalStep(catchRule.quantityStep, bnInst.quantityStep),
    };
    this.ruleCache.set(vKey, resolved);
    return resolved;
  }

  private async evaluatePosition(pos: WickPositionRecord, config: WickConfig, signal: AbortSignal, forced: boolean): Promise<void> {
    if (pos.mode === 'live' && this.heldLiveSymbols.has(pos.symbol)) return;
    if (this.inFlightPositions.has(pos.id)) return;
    this.inFlightPositions.add(pos.id);
    try {
      const adapter = this.adapters[pos.venue];
      const tracked = this.active.get(pos.id)?.makerOrder?.clientOrderId;
      if (pos.mode === 'live') {
        for (const original of this.store.listOrdersForPosition(pos.id)) {
          if (original.role !== 'unwind' || original.clientOrderId === tracked || this.hasAccountedTerminal(original.clientOrderId)) continue;
          if (!adapter) {
            this.escalateAttention(pos.id, `缺少 ${pos.venue.toUpperCase()} 适配器，无法核对历史平仓原单 ${original.clientOrderId}`);
            return;
          }
          const report = await adapter.queryOrder(original.symbol, original.clientOrderId, { signal, orderId: original.exchangeOrderId }).catch(() => null);
          if (report) {
            try { assertWickReport(report, original, pos.venue, 'unwind', 'live'); }
            catch { this.escalateAttention(pos.id, `平仓原单 ${original.clientOrderId} 查询回报身份不符`); return; }
            await this.handleVenueUnwindUpdate(pos.venue, report, config, signal);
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
      } else {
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
          this.untrackShadowMaker(venueSymbolKey(original.venue, original.symbol), original.clientOrderId);
          this.orderToPos.delete(original.clientOrderId);
        }
      }

      const freshPos = this.store.getPosition(pos.id);
      if (!freshPos || freshPos.status === 'closed' || freshPos.status === 'attention' || freshPos.status === 'hedging') return;

      const at = this.now();
      const dustUsd = dustCloseThresholdUsd(freshPos);
      const remainingCatch = sub(freshPos.catchQty, freshPos.catchClosedQty);
      const remainingBin = sub(freshPos.binanceQty, freshPos.binanceClosedQty);
      if (!isZero(freshPos.catchClosedQty) && Number(remainingCatch) * Number(freshPos.catchAvgPrice) < dustUsd &&
          Number(remainingBin) * Number(freshPos.binanceAvgPrice ?? freshPos.catchAvgPrice) < dustUsd) {
        const maker = this.active.get(pos.id)?.makerOrder;
        if (maker && !await this.cancelMakerOrder(maker, config, signal)) return;
        const dustReason = this.active.get(pos.id)?.lastTriggerReason ?? 'dust_close';
        if (this.checkAndFinalizeClosed(pos.id)) {
          if (freshPos.mode === 'shadow') this.recordShadowCloseEvent(pos.id, dustReason, at);
          return;
        }
      }

      const binTick = forced
        ? this.feed.getBook(freshPos.symbol)
        : this.feed.getFreshBook(freshPos.symbol, config.bookFreshnessMs, config.symbolBookFreshnessMs);
      const wsCatchBook = this.getVenueBook?.(freshPos.venue, freshPos.symbol, Math.max(3_000, config.bookFreshnessMs)) ?? null;
      let catchBid: string | null = wsCatchBook?.bid ?? null;
      let catchAsk: string | null = wsCatchBook?.ask ?? null;
      let catchBidQty: string | null = wsCatchBook?.bidQty ?? null;
      let catchAskQty: string | null = wsCatchBook?.askQty ?? null;
      if (!wsCatchBook && adapter) {
        const vKey = venueSymbolKey(freshPos.venue, freshPos.symbol);
        const cached = this.restDepthCache.get(vKey);
        if (!forced && cached && at >= cached.at && at - cached.at < REST_DEPTH_MIN_INTERVAL_MS) {
          catchBid = cached.bid;
          catchAsk = cached.ask;
          catchBidQty = cached.bids[0]?.[1] ?? null;
          catchAskQty = cached.asks[0]?.[1] ?? null;
        } else {
          const depth = await adapter.depth(freshPos.symbol, 5, { signal }).catch(() => null);
          if (depth && depth.bids.length && depth.asks.length) {
            catchBid = depth.bids[0]![0];
            catchAsk = depth.asks[0]![0];
            catchBidQty = depth.bids[0]![1];
            catchAskQty = depth.asks[0]![1];
            this.restDepthCache.set(vKey, { bid: catchBid, ask: catchAsk, bids: depth.bids, asks: depth.asks, at: this.now() });
          }
        }
      }

      const hasCatchDepth = Boolean(catchBid && catchAsk);
      if (!forced && (!binTick || !hasCatchDepth)) return;
      const binBid = binTick?.bid ?? freshPos.binanceAvgPrice ?? freshPos.catchAvgPrice;
      const binAsk = binTick?.ask ?? freshPos.binanceAvgPrice ?? freshPos.catchAvgPrice;

      const takerExitSpreadBps = catchBid && catchAsk
        ? (freshPos.direction === 'long_catch' ? diffBps(binAsk, catchBid) : diffBps(catchAsk, binBid))
        : Number.POSITIVE_INFINITY;
      const makerExitSpreadBps = catchBid && catchAsk
        ? (freshPos.direction === 'long_catch' ? diffBps(binAsk, catchAsk) : diffBps(catchBid, binBid))
        : Number.POSITIVE_INFINITY;
      const catchBboSpreadBps = catchBid && catchAsk ? diffBps(catchAsk, catchBid) : Number.POSITIVE_INFINITY;
      const venueMaxSpread = config.venues[freshPos.venue].maxSpreadBps;
      const maxAutoIocSpreadBps = Math.max(venueMaxSpread, 40);
      const iocBookHealthy = hasCatchDepth && catchBboSpreadBps <= maxAutoIocSpreadBps;

      const holdMs = at - freshPos.openedAt;
      const hardTimeout = holdMs >= config.maxHoldMinutes * 60_000;
      const entrySpread = freshPos.entrySpreadBps ?? 0;
      const targetExitSpreadBps = entrySpread > 0
        ? Math.max(config.exitTargetBps, entrySpread * (1 - config.exitCaptureRatio))
        : config.exitTargetBps;
      const capturedRatio = entrySpread > 0 ? (entrySpread - takerExitSpreadBps) / entrySpread : 0;
      const takerReverted = takerExitSpreadBps <= targetExitSpreadBps;
      const makerReverted = makerExitSpreadBps <= targetExitSpreadBps;
      const reverted = config.unwindMode === 'maker_first' ? (takerReverted || makerReverted) : takerReverted;

      const entry = this.getUniverseEntry(freshPos.venue, freshPos.symbol);
      let fundingCostBps = 0;
      let msToFunding = Number.POSITIVE_INFINITY;
      let fundingMakerExit = false;
      let fundingIocExit = false;
      if (entry && entry.nextFundingTime > at && entry.nextFundingTime - at <= config.preFundingCloseMin * 60_000) {
        msToFunding = entry.nextFundingTime - at;
        const netRate = freshPos.direction === 'long_catch'
          ? entry.catchFundingRatePct - entry.binanceFundingRatePct
          : entry.binanceFundingRatePct - entry.catchFundingRatePct;
        fundingCostBps = netRate * 100;
        if (fundingCostBps >= 5) {
          if (makerExitSpreadBps <= Math.max(targetExitSpreadBps, fundingCostBps * 0.8)) fundingMakerExit = true;
          const iocExtraCostBps = Math.max(0, takerExitSpreadBps - Math.max(0, config.exitTargetBps)) + 4;
          if (iocBookHealthy && fundingCostBps > iocExtraCostBps * 1.2 && (config.unwindMode === 'bilateral_ioc' || msToFunding <= 60_000)) {
            fundingIocExit = true;
          }
        }
      }

      const shouldUnwind = forced || freshPos.status === 'unwinding' || hardTimeout || reverted || fundingMakerExit || fundingIocExit;
      if (!shouldUnwind) return;

      const latestPos = this.store.tx(() => {
        const cur = this.store.getPosition(pos.id);
        // 查单或等待深度期间，急停可能已开始甚至完成撤单。拒绝时不得留下强平标志供下一轮执行。
        if (forced && (this.isCancelingPosition(pos.id) || tracked !== this.active.get(pos.id)?.makerOrder?.clientOrderId ||
            cur?.status !== freshPos.status || (pos.mode === 'live' && this.heldLiveSymbols.has(pos.symbol)))) {
          throw new ContractError(409, 'unwind_busy', '平仓原单或仓位状态已变化，本次强平尚未受理，可用同一请求编号重试');
        }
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
                `【CEX 接针超时盘口真空保护】${latestPos.mode === 'shadow' ? '[影子] ' : ''}${latestPos.venue.toUpperCase()} ${latestPos.symbol} 超时但盘口点差 ${Number.isFinite(catchBboSpreadBps) ? catchBboSpreadBps.toFixed(1) : '未知'} bps / Taker 价差 ${Number.isFinite(takerExitSpreadBps) ? takerExitSpreadBps.toFixed(1) : '未知'} bps，拒绝市价扫单，继续挂主动 Maker 等待回归`,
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
                `超时平仓遭遇 ${latestPos.venue.toUpperCase()} 盘口真空（点差 ${Number.isFinite(catchBboSpreadBps) ? catchBboSpreadBps.toFixed(1) : '未知'} bps，Taker 价差 ${Number.isFinite(takerExitSpreadBps) ? takerExitSpreadBps.toFixed(1) : '未知'} bps），拒绝盲目扫单，请人工核对平仓`,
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
          : takerReverted ? 'reverted_capture' : 'continuing';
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
              : reverted ? 'reverted_capture' : 'continuing';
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
        if (!useSchemeB && catchBid && catchAsk) {
          await this.stepShadowMaker(
            latestPos, state, catchBid, catchAsk, catchBidQty, catchAskQty, binBid, binAsk,
            allowedMakerSpreadBps, aggressiveMaker, triggerReason,
            takerExitSpreadBps, makerExitSpreadBps, capturedRatio, holdMs,
            config, signal,
          );
          return;
        }
        await this.executeShadowIoc(
          latestPos, state, catchBid, catchAsk, binBid, binAsk,
          triggerReason, takerExitSpreadBps, capturedRatio, holdMs,
          config, signal,
        );
        return;
      }

      if (!useSchemeB && catchBid && catchAsk) {
        await this.stepSchemeAMaker(latestPos, state, catchBid, catchAsk, catchBidQty, catchAskQty, binBid, binAsk, allowedMakerSpreadBps, aggressiveMaker, config, signal);
      } else {
        await this.executeSchemeBIoc(latestPos, state, catchBid, catchAsk, config, signal);
      }
    } finally {
      this.inFlightPositions.delete(pos.id);
    }
  }

  private async stepShadowMaker(
    pos: WickPositionRecord,
    state: ActiveUnwindState,
    catchBid: string,
    catchAsk: string,
    catchBidQty: string | null,
    catchAskQty: string | null,
    binBid: string,
    binAsk: string,
    allowedMakerSpreadBps: number,
    aggressive: boolean,
    triggerReason: string,
    takerExitSpreadBps: number,
    makerExitSpreadBps: number,
    capturedRatio: number,
    holdMs: number,
    config: WickConfig,
    signal: AbortSignal,
  ): Promise<void> {
    const at = this.now();
    const curPos = this.store.getPosition(pos.id) ?? pos;
    const dustUsd = dustCloseThresholdUsd(curPos);
    const remainingCatch = sub(curPos.catchQty, curPos.catchClosedQty);
    if (cmp(remainingCatch, '0') <= 0 || (!isZero(curPos.catchClosedQty) && Number(remainingCatch) * Number(curPos.catchAvgPrice) < dustUsd)) {
      if (state.makerOrder) await this.cancelMakerOrder(state.makerOrder, config, signal);
      const remBin = sub(curPos.binanceQty, curPos.binanceClosedQty);
      if (cmp(remBin, '0') > 0) await this.hedger.executeBinanceUnwind(curPos.id, remBin, config, signal, at);
      if (this.checkAndFinalizeClosed(curPos.id)) this.recordShadowCloseEvent(curPos.id, triggerReason, at);
      return;
    }

    let rules: { tickSize: string; commonQtyStep: string };
    try { rules = await this.resolveUnwindRules(curPos.venue, curPos.symbol, signal); }
    catch { return; }

    const closeSide: 'buy' | 'sell' = curPos.direction === 'long_catch' ? 'sell' : 'buy';
    const qty = floorToStep(remainingCatch, rules.commonQtyStep);
    if (isZero(qty)) {
      if (state.makerOrder) await this.cancelMakerOrder(state.makerOrder, config, signal);
      if (this.checkAndFinalizeClosed(curPos.id)) this.recordShadowCloseEvent(curPos.id, triggerReason, at);
      return;
    }

    const restingMaker = state.makerOrder ? (this.store.getOrder(state.makerOrder.clientOrderId) ?? state.makerOrder) : null;
    const restingActive = restingMaker && !isTerminalOrderStatus(restingMaker.status) ? restingMaker : null;
    const desiredPrice = computeMakerUnwindPrice({
      closeSide,
      catchBid,
      catchAsk,
      binBid,
      binAsk,
      tickSize: rules.tickSize,
      allowedMakerSpreadBps,
      aggressive,
      restingOrderPrice: restingActive?.price ?? null,
      restingOrderQty: restingActive ? sub(restingActive.qty, restingActive.filledQty) : null,
      catchBidQty,
      catchAskQty,
    });
    const vKey = venueSymbolKey(curPos.venue, curPos.symbol);

    if (state.makerOrder) {
      const latestOrder = this.store.getOrder(state.makerOrder.clientOrderId);
      if (!latestOrder || isTerminalOrderStatus(latestOrder.status)) {
        this.untrackShadowMaker(vKey, state.makerOrder.clientOrderId);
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
                anchorPrice: closeSide === 'sell' ? catchAsk : catchBid,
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
        if (this.store.listOrdersForPosition(curPos.id).some(o => o.role === 'unwind' && !this.hasAccountedTerminal(o.clientOrderId))) return null;
        const rem = sub(latest.catchQty, latest.catchClosedQty);
        const placeQty = floorToStep(rem, rules.commonQtyStep);
        if (isZero(placeQty)) return null;
        const nowAt = this.now();
        const clientOrderId = makeCatchClientOrderId(latest.venue, 'unwind', 0, nowAt);
        const rec: WickOrderRecord = {
          clientOrderId,
          exchangeOrderId: `shadow-${clientOrderId}`,
          venue: latest.venue,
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
          feeUsd: null,
          anchorPrice: closeSide === 'sell' ? catchAsk : catchBid,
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
        this.trackShadowMaker(vKey, clientOrderId);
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
            venue: curPos.venue,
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
              catchBid,
              catchAsk,
              binBid,
              binAsk,
              catchClosePx: placed.price,
              binClosePx: closeSide === 'sell' ? binAsk : binBid,
            },
          });
        } catch { /* ignore */ }
      }
    }
    // Note: Day-1 shadow fidelity fix — NO REST depth or BBO virtual fill fallback here!
    // Resting shadow maker orders fill EXCLUSIVELY via handleShadowVenueTrade().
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
        if (order) this.untrackShadowMaker(venueSymbolKey(order.venue, order.symbol), clientOrderId);
        return;
      }
      if (!pos || pos.status === 'closed' || pos.status === 'attention' || pos.status === 'hedging') return;

      const remOrder = sub(order.qty, order.filledQty);
      const remPos = sub(pos.catchQty, pos.catchClosedQty);
      const maxFill = min(remOrder, remPos);
      if (cmp(maxFill, '0') <= 0) return;

      const vKey = venueSymbolKey(pos.venue, pos.symbol);
      const entry = this.getUniverseEntry(pos.venue, pos.symbol);
      const qtyStep = entry?.rules.commonQtyStep ?? this.ruleCache.get(vKey)?.commonQtyStep;
      const rawFill = min(maxFill, availableQty);
      const fillQty = qtyStep ? floorToStep(rawFill, qtyStep) : rawFill;
      if (cmp(fillQty, '0') <= 0) return;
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
        const curRemPos = sub(curPos.catchQty, curPos.catchClosedQty);
        const effFill = min(fillQty, min(curRemOrd, curRemPos));
        if (cmp(effFill, '0') <= 0) return null;

        const newFilled = add(curOrd.filledQty, effFill);
        const newRemOrd = sub(curOrd.qty, newFilled);
        const newRemPos = sub(curRemPos, effFill);
        const isOrderFull = cmp(newRemOrd, '0') <= 0;
        const dustUsd = dustCloseThresholdUsd(curPos);
        const isDustComplete = !isOrderFull && Number(newRemPos) * Number(curPos.catchAvgPrice) < dustUsd;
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
        const total = accrueFill(curPos.catchClosedQty, curPos.catchCloseAvgPrice, curPos.catchCloseNotional, change.qty, change.notional);
        if (cmp(total.qty, curPos.catchQty) > 0) throw new Error('影子平仓累计成交量超出原仓位');
        this.store.upsertPosition({
          ...curPos,
          status: curPos.status === 'hedged' ? 'unwinding' : curPos.status,
          unwindingAt: curPos.unwindingAt ?? at,
          catchClosedQty: total.qty,
          catchCloseNotional: total.notional,
          catchCloseAvgPrice: total.avg,
          updatedAt: at,
        });
        return { isTerminal, nextOrd };
      });
      if (!committed) return;

      const state = this.active.get(positionId);
      const refreshedOrder = this.store.getOrder(clientOrderId) ?? committed.nextOrd;
      if (committed.isTerminal) {
        this.untrackShadowMaker(vKey, clientOrderId);
        this.orderToPos.delete(clientOrderId);
        if (state?.makerOrder?.clientOrderId === clientOrderId) state.makerOrder = null;
      } else if (state?.makerOrder?.clientOrderId === clientOrderId) {
        state.makerOrder = refreshedOrder;
      }

      const afterCatch = this.store.getPosition(positionId);
      if (afterCatch && afterCatch.status !== 'closed' && afterCatch.status !== 'attention') {
        const targetBinTotal = cmp(afterCatch.catchClosedQty, afterCatch.binanceQty) <= 0
          ? afterCatch.catchClosedQty
          : afterCatch.binanceQty;
        const gap = sub(targetBinTotal, afterCatch.binanceClosedQty);
        if (cmp(gap, '0') > 0) {
          await this.hedger.executeBinanceUnwind(positionId, gap, config, signal, triggerAt);
        }
        const closeReason = state?.lastTriggerReason ?? 'maker_fill';
        if (this.checkAndFinalizeClosed(positionId)) this.recordShadowCloseEvent(positionId, closeReason, at);
      }
    });
  }

  private async executeShadowIoc(
    latestPos: WickPositionRecord,
    state: ActiveUnwindState,
    catchBid: string | null,
    catchAsk: string | null,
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

    await this.enqueueReport(latestPos.id, async () => {
      const at = this.now();
      const catchClosePx = latestPos.direction === 'long_catch' ? (catchBid ?? latestPos.catchAvgPrice) : (catchAsk ?? latestPos.catchAvgPrice);
      const updatedShadow = this.store.tx(() => {
        const cur = this.store.getPosition(latestPos.id);
        if (!cur || cur.status === 'closed' || cur.status === 'attention' || cur.status === 'hedging') return 'skip' as const;
        const remCatch = sub(cur.catchQty, cur.catchClosedQty);
        const remBin = sub(cur.binanceQty, cur.binanceClosedQty);
        if (cmp(remCatch, '0') <= 0 && cmp(remBin, '0') <= 0) return 'already_closed' as const;

        if (cmp(remCatch, '0') > 0) {
          const unwindOrderId = makeCatchClientOrderId(cur.venue, 'unwind', 0, at);
          const catchDeltaNotional = mul(remCatch, catchClosePx);
          this.store.upsertOrder({
            clientOrderId: unwindOrderId,
            exchangeOrderId: `shadow-${unwindOrderId}`,
            venue: cur.venue,
            mode: 'shadow',
            symbol: cur.symbol,
            role: 'unwind',
            orderType: 'IOC',
            tier: 0,
            side: cur.direction === 'long_catch' ? 'sell' : 'buy',
            price: catchClosePx,
            qty: remCatch,
            filledQty: remCatch,
            accountedQty: remCatch,
            accountedNotional: catchDeltaNotional,
            avgPrice: catchClosePx,
            feeUsd: null,
            anchorPrice: catchClosePx,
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
          const nextClosed = accrueFill(cur.catchClosedQty, cur.catchCloseAvgPrice, cur.catchCloseNotional, remCatch, catchDeltaNotional);
          this.store.upsertPosition({
            ...cur,
            status: 'unwinding',
            unwindingAt: cur.unwindingAt ?? at,
            catchClosedQty: nextClosed.qty,
            catchCloseAvgPrice: nextClosed.avg,
            catchCloseNotional: nextClosed.notional,
            updatedAt: at,
          });
        }
        return 'unwound_catch' as const;
      });
      if (updatedShadow === 'skip') return;

      if (updatedShadow === 'unwound_catch') {
        const unwindSide: 'buy' | 'sell' = latestPos.direction === 'long_catch' ? 'sell' : 'buy';
        const exitSpreadNum = Number.isFinite(takerExitSpreadBps) ? Number(takerExitSpreadBps.toFixed(2)) : null;
        state.shadowTriggerRecorded = true;
        try {
          this.onRecordEvent?.({
            at,
            venue: latestPos.venue,
            symbol: latestPos.symbol,
            kind: 'shadow_unwind_trigger',
            side: unwindSide,
            refId: latestPos.id,
            price: catchClosePx,
            qty: latestPos.catchQty,
            spreadBps: exitSpreadNum,
            detail: {
              reason: triggerReason,
              direction: latestPos.direction,
              entrySpreadBps: latestPos.entrySpreadBps,
              capturedRatio: Number.isFinite(capturedRatio) ? Number(capturedRatio.toFixed(4)) : null,
              holdMs,
              makerClose: false,
              catchBid,
              catchAsk,
              binBid,
              binAsk,
              catchClosePx,
              binClosePx: latestPos.direction === 'long_catch' ? binAsk : binBid,
            },
          });
        } catch { /* ignore */ }
      }

      const afterCatch = this.store.getPosition(latestPos.id);
      if (afterCatch && afterCatch.status !== 'closed' && afterCatch.status !== 'attention') {
        const targetBin = cmp(afterCatch.catchClosedQty, afterCatch.binanceQty) <= 0 ? afterCatch.catchClosedQty : afterCatch.binanceQty;
        const binGap = sub(targetBin, afterCatch.binanceClosedQty);
        if (cmp(binGap, '0') > 0) {
          await this.hedger.executeBinanceUnwind(afterCatch.id, binGap, config, signal, at);
        }
        if (this.checkAndFinalizeClosed(latestPos.id)) this.recordShadowCloseEvent(latestPos.id, triggerReason, this.now());
      }
    });
  }

  private recordShadowCloseEvent(positionId: string, triggerReason: string, at: number): void {
    const finalPos = this.store.getPosition(positionId);
    if (!finalPos || finalPos.status !== 'closed') return;
    const unwindSide: 'buy' | 'sell' = finalPos.direction === 'long_catch' ? 'sell' : 'buy';
    const catchClosePx = finalPos.catchCloseAvgPrice ?? finalPos.catchAvgPrice;
    const binClosePx = finalPos.binanceCloseAvgPrice ?? finalPos.binanceAvgPrice ?? finalPos.catchAvgPrice;
    const holdMs = (finalPos.closedAt ?? at) - finalPos.openedAt;
    try {
      this.onRecordEvent?.({
        at: finalPos.closedAt ?? at,
        venue: finalPos.venue,
        symbol: finalPos.symbol,
        kind: 'shadow_close',
        side: unwindSide,
        refId: finalPos.id,
        price: catchClosePx,
        qty: finalPos.catchQty,
        spreadBps: finalPos.exitSpreadBps,
        detail: {
          reason: triggerReason,
          direction: finalPos.direction,
          holdMs,
          entrySpreadBps: finalPos.entrySpreadBps,
          realizedPnlUsd: finalPos.realizedPnlUsd,
          feesUsd: finalPos.feesUsd,
          netPnlUsd: finalPos.netPnlUsd,
          catchClosePx,
          binClosePx,
        },
      });
    } catch { /* ignore */ }
  }

  private async reconcileUncertainVenueOrder(
    venue: CatchVenueId,
    positionId: string,
    symbol: string,
    clientOrderId: string,
    config: WickConfig,
    signal: AbortSignal,
    allowWorkingMaker: boolean,
  ): Promise<{ settled: boolean; report: VenueOrderReport | null }> {
    const adapter = this.adapters[venue];
    if (!adapter) {
      this.escalateAttention(positionId, `缺少 ${venue.toUpperCase()} 适配器，无法核对未知委托 ${clientOrderId}`);
      return { settled: false, report: null };
    }
    for (const delay of UNCERTAIN_VENUE_BACKOFF_MS) {
      if (signal.aborted) return { settled: false, report: null };
      await this.sleep(delay, signal);
      try {
        const stored = this.store.getOrder(clientOrderId);
        const rep = await adapter.queryOrder(symbol, clientOrderId, { signal, orderId: stored?.exchangeOrderId });
        if (rep) {
          assertWickReport(rep, this.store.getOrder(clientOrderId), venue, 'unwind', 'live');
          await this.handleVenueUnwindUpdate(venue, rep, config, signal);
          if (isTerminalOrderStatus(rep.status)) {
            if (this.hasAccountedTerminal(clientOrderId)) return { settled: true, report: rep };
            continue;
          }
          if (!allowWorkingMaker) {
            const canceled = await adapter.cancelOrder(symbol, clientOrderId, {
              signal,
              orderId: rep.orderId,
              beforeSend: () => {
                this.assertCredentialsIntact?.();
                this.recordLiveAttempt(clientOrderId);
              },
            }).catch(() => null);
            if (canceled && !('missing' in canceled) && canceled.clientOrderId === clientOrderId && canceled.symbol === symbol) {
              await this.handleVenueUnwindUpdate(venue, canceled, config, signal);
              if (this.hasAccountedTerminal(clientOrderId)) return { settled: true, report: canceled };
            }
          } else {
            return { settled: true, report: rep };
          }
        }
      } catch { /* transient read error */ }
    }
    this.escalateAttention(positionId, `${venue.toUpperCase()} 平仓委托 ${clientOrderId} 结果未知且核验超时，停止重试等待人工核对`);
    return { settled: false, report: null };
  }

  private async stepSchemeAMaker(
    pos: WickPositionRecord,
    state: ActiveUnwindState,
    catchBid: string,
    catchAsk: string,
    catchBidQty: string | null,
    catchAskQty: string | null,
    binBid: string,
    binAsk: string,
    allowedMakerSpreadBps: number,
    aggressive: boolean,
    config: WickConfig,
    signal: AbortSignal,
  ): Promise<void> {
    const adapter = this.adapters[pos.venue];
    if (!adapter) {
      this.escalateAttention(pos.id, `缺少 ${pos.venue.toUpperCase()} 适配器，无法继续 Maker 平仓`);
      return;
    }
    const at = this.now();
    const curPos = this.store.getPosition(pos.id) ?? pos;
    const remainingCatch = sub(curPos.catchQty, curPos.catchClosedQty);
    if (cmp(remainingCatch, '0') <= 0) {
      const remBin = sub(curPos.binanceQty, curPos.binanceClosedQty);
      if (cmp(remBin, '0') > 0) await this.hedger.executeBinanceUnwind(pos.id, remBin, config, signal, at);
      this.checkAndFinalizeClosed(pos.id);
      return;
    }

    let rules: { tickSize: string; commonQtyStep: string };
    try { rules = await this.resolveUnwindRules(curPos.venue, curPos.symbol, signal); }
    catch (error) {
      this.escalateAttention(pos.id, `平仓获取合约规则失败：${sanitizeErrorText(error)}`);
      return;
    }

    const closeSide: 'buy' | 'sell' = curPos.direction === 'long_catch' ? 'sell' : 'buy';
    const qty = floorToStep(remainingCatch, rules.commonQtyStep);
    if (isZero(qty)) {
      if (state.makerOrder && !await this.cancelMakerOrder(state.makerOrder, config, signal)) return;
      if (!this.checkAndFinalizeClosed(pos.id)) this.escalateAttention(pos.id, '平仓余量低于双所共同步长，须核对两腿残余敞口');
      return;
    }

    const restingMaker = state.makerOrder ? (this.store.getOrder(state.makerOrder.clientOrderId) ?? state.makerOrder) : null;
    const restingActive = restingMaker && !isTerminalOrderStatus(restingMaker.status) ? restingMaker : null;
    const targetPrice = closeSide === 'sell' ? catchAsk : catchBid;
    const desiredPrice = computeMakerUnwindPrice({
      closeSide,
      catchBid,
      catchAsk,
      binBid,
      binAsk,
      tickSize: rules.tickSize,
      allowedMakerSpreadBps,
      aggressive,
      restingOrderPrice: restingActive?.price ?? null,
      restingOrderQty: restingActive ? sub(restingActive.qty, restingActive.filledQty) : null,
      catchBidQty,
      catchAskQty,
    });

    if (state.makerOrder && state.makerOrder.status === 'unknown') {
      const rec = await this.reconcileUncertainVenueOrder(curPos.venue, pos.id, pos.symbol, state.makerOrder.clientOrderId, config, signal, true);
      if (!rec.settled || !rec.report || isTerminalOrderStatus(rec.report.status)) {
        if (rec.settled) state.makerOrder = null;
        return;
      }
    }

    if (state.makerOrder) {
      if (cmp(state.makerOrder.price, desiredPrice) === 0 || at - state.lastRepriceAt < MAKER_REPRICE_MS) return;
      const maker = state.makerOrder;
      const canModify = adapter.supportsInPlaceModify === true
        && adapter.modifyLimit !== undefined
        && maker.mode === 'live'
        && maker.status === 'new'
        && isZero(maker.filledQty)
        && cmp(maker.qty, qty) === 0;
      if (canModify) {
        try {
          const rep = await adapter.modifyLimit!(
            {
              clientOrderId: maker.clientOrderId,
              orderId: maker.exchangeOrderId,
              symbol: curPos.symbol,
              side: closeSide,
              price: desiredPrice,
              quantity: maker.qty,
            },
            {
              signal,
              beforeSend: () => {
                this.assertCredentialsIntact?.();
                const latest = this.store.getOrder(maker.clientOrderId);
                if (!latest || isTerminalOrderStatus(latest.status) || !isZero(latest.filledQty) || latest.status === 'unknown') {
                  throw new CatchVenueOrderError(curPos.venue, 'not-sent', '平仓挂单在改单发送前状态已变化');
                }
                this.recordLiveAttempt(maker.clientOrderId);
              },
            },
          );
          if ('missing' in rep) {
            const queried = await adapter.queryOrder(curPos.symbol, maker.clientOrderId, { signal, orderId: maker.exchangeOrderId }).catch(() => null);
            if (queried) {
              await this.handleVenueUnwindUpdate(curPos.venue, queried, config, signal);
              const refreshed = this.store.getOrder(maker.clientOrderId);
              state.makerOrder = !refreshed || isTerminalOrderStatus(refreshed.status) ? null : refreshed;
              return;
            }
            const latest = this.store.getOrder(maker.clientOrderId) ?? maker;
            if (isTerminalOrderStatus(latest.status)) { state.makerOrder = null; return; }
            const unk = mergeOrderMonotonic(latest, { ...latest, status: 'unknown', updatedAt: this.now() });
            this.store.upsertOrder(unk);
            state.makerOrder = isTerminalOrderStatus(unk.status) ? null : unk;
            return;
          }
          await this.handleVenueUnwindUpdate(curPos.venue, rep, config, signal, false, { authoritativePrice: true, anchorPrice: targetPrice });
          const refreshed = this.store.getOrder(maker.clientOrderId);
          state.makerOrder = !refreshed || isTerminalOrderStatus(refreshed.status) ? null : refreshed;
          state.lastRepriceAt = this.now();
          return;
        } catch (error) {
          if (error instanceof VenueError && error.kind === 'not-sent') {
            const latest = this.store.getOrder(maker.clientOrderId);
            state.makerOrder = !latest || isTerminalOrderStatus(latest.status) ? null : latest;
            return;
          }
          if (error instanceof CatchVenueOrderError && error.kind === 'rejected') {
            const latest = this.store.getOrder(maker.clientOrderId);
            if (!latest || isTerminalOrderStatus(latest.status)) { state.makerOrder = null; return; }
            await this.cancelMakerOrder(latest, config, signal);
            return;
          }
          const latest = this.store.getOrder(maker.clientOrderId) ?? maker;
          if (isTerminalOrderStatus(latest.status)) { state.makerOrder = null; return; }
          const unk = mergeOrderMonotonic(latest, { ...latest, status: 'unknown', updatedAt: this.now() });
          this.store.upsertOrder(unk);
          state.makerOrder = isTerminalOrderStatus(unk.status) ? null : unk;
          return;
        }
      }
      await this.cancelMakerOrder(state.makerOrder, config, signal);
      return;
    }

    const clientOrderId = makeCatchClientOrderId(curPos.venue, 'unwind', 0, at);
    const rec: WickOrderRecord = {
      clientOrderId,
      exchangeOrderId: null,
      venue: curPos.venue,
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
      feeUsd: null,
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
      const rep = await adapter.placeLimit(
        {
          clientOrderId,
          symbol: curPos.symbol,
          side: closeSide,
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
      assertWickReport(rep, this.store.getOrder(clientOrderId) ?? rec, curPos.venue, 'unwind', 'live');
      await this.handleVenueUnwindUpdate(curPos.venue, rep, config, signal);
    } catch (error) {
      if (error instanceof CatchVenueOrderError && error.kind === 'rejected' && !this.store.getOrder(clientOrderId)?.exchangeOrderId) {
        if (persisted) {
          this.store.upsertOrder(mergeOrderMonotonic(this.store.getOrder(clientOrderId), {
            ...rec, status: 'rejected', updatedAt: this.now(), closedAt: this.now(),
          }));
        }
        state.makerOrder = null;
        this.orderToPos.delete(clientOrderId);
      } else if (persisted) {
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
    catchBid: string | null,
    catchAsk: string | null,
    config: WickConfig,
    signal: AbortSignal,
  ): Promise<void> {
    if (state.makerOrder && !await this.cancelMakerOrder(state.makerOrder, config, signal)) return;
    const adapter = this.adapters[pos.venue];
    if (!adapter) {
      this.escalateAttention(pos.id, `缺少 ${pos.venue.toUpperCase()} 适配器，无法执行强平`);
      return;
    }

    let rules: { tickSize: string; commonQtyStep: string };
    try { rules = await this.resolveUnwindRules(pos.venue, pos.symbol, signal); }
    catch (error) {
      this.escalateAttention(pos.id, `强平获取合约规则失败：${sanitizeErrorText(error)}`);
      return;
    }

    const closeSide: 'buy' | 'sell' = pos.direction === 'long_catch' ? 'sell' : 'buy';
    const slips = catchBid && catchAsk ? [50, 120, -1] : [-1];

    for (const slip of slips) {
      const latest = this.store.getPosition(pos.id);
      if (!latest || latest.status === 'closed' || latest.status === 'attention') return;
      const remCatch = sub(latest.catchQty, latest.catchClosedQty);
      const toClose = floorToStep(remCatch, rules.commonQtyStep);
      if (isZero(toClose)) break;

      const at = this.now();
      const clientOrderId = makeCatchClientOrderId(latest.venue, 'unwind', 0, at);
      const refPrice = (closeSide === 'sell' ? catchBid : catchAsk) ?? latest.catchAvgPrice;
      const px = slip > 0
        ? priceAtOffsetBps(refPrice, closeSide === 'sell' ? -slip : slip, rules.tickSize, closeSide === 'sell' ? 'floor' : 'ceil')
        : refPrice;
      const rec: WickOrderRecord = {
        clientOrderId,
        exchangeOrderId: null,
        venue: latest.venue,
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
        feeUsd: null,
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
          ? await adapter.placeLimit(
              { clientOrderId, symbol: latest.symbol, side: closeSide, timeInForce: 'IOC', reduceOnly: true, price: px, quantity: toClose },
              { signal, beforeSend: () => { this.persistBeforeSend(rec, latest.id); persisted = true; } },
            )
          : await adapter.placeMarket(
              { clientOrderId, symbol: latest.symbol, side: closeSide, reduceOnly: true, quantity: toClose },
              { signal, beforeSend: () => { this.persistBeforeSend(rec, latest.id); persisted = true; } },
            );

        assertWickReport(rep, this.store.getOrder(clientOrderId) ?? rec, latest.venue, 'unwind', 'live');
        await this.handleVenueUnwindUpdate(latest.venue, rep, config, signal);
        if (!this.hasAccountedTerminal(clientOrderId)) {
          const verified = await this.reconcileUncertainVenueOrder(latest.venue, latest.id, latest.symbol, clientOrderId, config, signal, false);
          if (!verified.settled) return;
        }
      } catch (error) {
        if (error instanceof CatchVenueOrderError && error.kind === 'rejected' && !this.store.getOrder(clientOrderId)?.exchangeOrderId) {
          if (persisted) {
            this.store.upsertOrder(mergeOrderMonotonic(this.store.getOrder(clientOrderId), {
              ...rec, status: 'rejected', updatedAt: this.now(), closedAt: this.now(),
            }));
          }
          if (slip === -1) {
            this.escalateAttention(latest.id, `${latest.venue.toUpperCase()} 市价强平被拒：${sanitizeErrorText(error)}`);
            return;
          }
          continue;
        }
        if (persisted) {
          this.store.upsertOrder(mergeOrderMonotonic(this.store.getOrder(clientOrderId), {
            ...rec, status: 'unknown', updatedAt: this.now(),
          }));
          const recov = await this.reconcileUncertainVenueOrder(latest.venue, latest.id, latest.symbol, clientOrderId, config, signal, false);
          if (!recov.settled) return;
        } else if (slip === -1) {
          this.escalateAttention(latest.id, `${latest.venue.toUpperCase()} 强平未发送：${sanitizeErrorText(error)}`);
          return;
        }
      }
    }

    const finalPos = this.store.getPosition(pos.id);
    if (finalPos && finalPos.status !== 'closed' && finalPos.status !== 'attention') {
      const targetBin = cmp(finalPos.catchClosedQty, finalPos.binanceQty) <= 0 ? finalPos.catchClosedQty : finalPos.binanceQty;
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
    const closed = this.store.tx((): WickPositionRecord | null => {
      const cur = this.store.getPosition(positionId);
      if (!cur || cur.status === 'closed' || cur.status === 'attention' || cur.status === 'hedging') return null;
      if (isZero(cur.catchClosedQty)) return null;
      const dustUsd = dustCloseThresholdUsd(cur);
      const remCatchUsd = Math.max(0, Number(sub(cur.catchQty, cur.catchClosedQty))) * Number(cur.catchAvgPrice);
      const remBinUsd = Math.max(0, Number(sub(cur.binanceQty, cur.binanceClosedQty))) * Number(cur.binanceAvgPrice ?? cur.catchAvgPrice);
      if (remCatchUsd >= dustUsd || remBinUsd >= dustUsd) return null;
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
      `【CEX 接针平仓完成】${closed.mode === 'shadow' ? '[影子] ' : ''}${closed.venue.toUpperCase()} ${closed.symbol} 净盈亏 $${Number(closed.netPnlUsd ?? '0').toFixed(2)}（毛利 $${Number(closed.realizedPnlUsd ?? '0').toFixed(2)}，四腿手续费 $${Number(closed.feesUsd ?? '0').toFixed(2)}，持仓 ${Math.round((at - closed.openedAt) / 1000)}s）`,
    );
    return true;
  }

  private escalateAttention(positionId: string, reason: string): void {
    const cur = this.store.getPosition(positionId);
    if (!cur) return;
    const safeReason = sanitizeErrorText(reason);
    this.store.upsertPosition({
      ...cur,
      status: 'attention',
      closedAt: null,
      netPnlUsd: null,
      feesUsd: null,
      attentionReason: safeReason,
      updatedAt: this.now(),
    });
    this.clearActivePosition(positionId);
    this.onHaltRequired(safeReason, positionId);
    this.onAlert('fault', `【CEX 接针平仓异常】${cur.venue.toUpperCase()} ${cur.symbol}：${safeReason}；已切换 halted，请人工核对两所仓位`);
  }
}
