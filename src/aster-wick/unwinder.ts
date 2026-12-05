// Mean-reversion and timeout unwinder for aster-wick.
// Enforces:
// - Synchronous per-position single-flight lock before any await (P0-2)
// - Single durable transactional fill accounting entry (`wick_orders.accounted_qty`) shared by WS & HTTP (P0-1/P0-2)
// - Bounded query verification on Aster `uncertain` unwind orders before retrying (P0-2)
// - Dynamic contract rule fallback via aster.limitRule + binance.instrument when symbol left universe (P1-5)
// - Freshness-checked book reads and guaranteed maker cancel before finalizing close (P1-5)
import { randomBytes } from 'node:crypto';
import { anySignal } from '../any-signal.mjs';
import { AsterOrderError, type AsterDepth, type LimitMarketRule, type LimitOrderReport, type LimitOrderRequest, type MarketOrderRequest } from '../aster/trading.ts';
import type { VenueConnector } from '../connector.ts';
import { add, cmp, floorToStep, isZero, sub } from '../decimal.ts';
import type { BinanceBookFeed } from './binance-feed.ts';
import type { WickHedger } from './hedger.ts';
import { isTerminalOrderStatus, mergeOrderMonotonic } from './quoter.ts';
import type { WickStore } from './store.ts';
import {
  commonDecimalStep,
  diffBps,
  priceAtOffsetBps,
  sanitizeErrorText,
  weightedAvgPrice,
  WICK_ORDER_PREFIX,
  type UniverseSymbolEntry,
  type WickConfig,
  type WickOrderRecord,
  type WickPositionRecord,
} from './types.ts';

const ASTER_TAKER_FEE_RATE = 0.0004;
const BINANCE_TAKER_FEE_RATE = 0.0004;
const MAKER_REPRICE_MS = 2_000;
const UNCERTAIN_ASTER_BACKOFF_MS = [300, 1_000, 2_000, 4_000, 5_000];

export interface UnwinderAsterApi {
  placeLimit(accountId: string, request: LimitOrderRequest, options: { signal: AbortSignal; beforeSend: () => void }): Promise<LimitOrderReport>;
  placeMarket(accountId: string, request: MarketOrderRequest, options: { signal: AbortSignal; beforeSend: () => void }): Promise<LimitOrderReport>;
  cancelOrder(accountId: string, symbol: string, clientOrderId: string, options: { signal: AbortSignal; beforeSend: () => void }): Promise<{ missing: true } | LimitOrderReport>;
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
  store: WickStore;
  getUniverseEntry: (symbol: string) => UniverseSymbolEntry | undefined;
  onPositionClosed?: (pos: WickPositionRecord) => void;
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

export function computePositionPnl(pos: WickPositionRecord, asterWasMakerClose: boolean): {
  exitSpreadBps: number | null;
  realizedPnlUsd: string;
  feesUsd: string;
  netPnlUsd: string;
} {
  const closedAsterQty = Number(pos.asterClosedQty);
  const closedBinQty = Number(pos.binanceClosedQty);
  const qty = Math.min(closedAsterQty, closedBinQty);
  const astOpen = Number(pos.asterAvgPrice);
  const astClose = Number(pos.asterCloseAvgPrice ?? pos.asterAvgPrice);
  const binOpen = Number(pos.binanceAvgPrice ?? pos.asterAvgPrice);
  const binClose = Number(pos.binanceCloseAvgPrice ?? binOpen);

  if (!Number.isFinite(qty) || qty <= 0) {
    return { exitSpreadBps: null, realizedPnlUsd: '0', feesUsd: '0', netPnlUsd: '0' };
  }

  const asterPnl = pos.direction === 'long_aster' ? (astClose - astOpen) * qty : (astOpen - astClose) * qty;
  const binPnl = pos.direction === 'long_aster' ? (binOpen - binClose) * qty : (binClose - binOpen) * qty;
  const grossPnl = asterPnl + binPnl;

  const binOpenNotional = binOpen * qty;
  const binCloseNotional = binClose * qty;
  const astCloseNotional = astClose * qty;
  const fees = (binOpenNotional + binCloseNotional) * BINANCE_TAKER_FEE_RATE
    + (asterWasMakerClose ? 0 : astCloseNotional * ASTER_TAKER_FEE_RATE);
  const net = grossPnl - fees;

  const exitSpreadBps = pos.direction === 'long_aster'
    ? Number(diffBps(String(binClose), String(astClose)).toFixed(2))
    : Number(diffBps(String(astClose), String(binClose)).toFixed(2));

  return {
    exitSpreadBps,
    realizedPnlUsd: grossPnl.toFixed(4),
    feesUsd: fees.toFixed(4),
    netPnlUsd: net.toFixed(4),
  };
}

export class WickUnwinder {
  private readonly asterAccountId: string;
  private readonly aster: UnwinderAsterApi;
  private readonly binance: Pick<VenueConnector, 'instrument'>;
  private readonly hedger: WickHedger;
  private readonly feed: BinanceBookFeed;
  private readonly store: WickStore;
  private readonly getUniverseEntry: (symbol: string) => UniverseSymbolEntry | undefined;
  private readonly onPositionClosed?: (pos: WickPositionRecord) => void;
  private readonly onHaltRequired: (reason: string, positionId: string) => void;
  private readonly onAlert: (category: 'fault' | 'progress', text: string) => void;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;

  private readonly active = new Map<string, ActiveUnwindState>();
  private readonly orderToPos = new Map<string, string>();
  /** Synchronous per-position lock acquired BEFORE any await (P0-2). */
  private readonly inFlightPositions = new Set<string>();
  /** Per-position queue serializing concurrent WS & HTTP unwind report arrivals. */
  private readonly reportQueues = new Map<string, Promise<void>>();
  private readonly ruleCache = new Map<string, { tickSize: string; commonQtyStep: string }>();

  constructor(deps: UnwinderDeps) {
    this.asterAccountId = deps.asterAccountId;
    this.aster = deps.aster;
    this.binance = deps.binance;
    this.hedger = deps.hedger;
    this.feed = deps.feed;
    this.store = deps.store;
    this.getUniverseEntry = deps.getUniverseEntry;
    this.onPositionClosed = deps.onPositionClosed;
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
    await this.evaluatePosition(pos, config, signal, true);
    return this.store.getPosition(positionId) ?? pos;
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
    this.active.delete(positionId);
    return closed;
  }

  /**
   * Single unified idempotent entry for ALL `wk-u*` reports (Aster WS push, Scheme A HTTP reply, Scheme B HTTP reply).
   * Atomically claims `accounted_qty` delta in SQLite and dispatches ONLY the remaining Binance gap (P0-1/P0-2).
   */
  handleAsterUnwindUpdate(report: LimitOrderReport, config: WickConfig, signal: AbortSignal, asterWasMaker = true): Promise<string> {
    const positionId = this.orderToPos.get(report.clientOrderId) ?? this.store.getOrder(report.clientOrderId)?.positionId;
    if (!positionId) return Promise.resolve('0');
    return this.enqueueReport(positionId, () => this.applyUnwindReportInternal(positionId, report, config, signal, asterWasMaker));
  }

  /** Cancel any resting `wk-u*` unwind maker orders (called on stop/drain). */
  async cancelAllMakerUnwinds(signal: AbortSignal): Promise<void> {
    for (const state of this.active.values()) {
      if (!state.makerOrder) continue;
      const ord = state.makerOrder;
      try {
        await this.aster.cancelOrder(this.asterAccountId, ord.symbol, ord.clientOrderId, {
          signal,
          beforeSend: () => {
            const cur = this.store.getOrder(ord.clientOrderId) ?? ord;
            if (!isTerminalOrderStatus(cur.status)) {
              this.store.upsertOrder({ ...cur, status: 'canceling', updatedAt: this.now() });
            }
          },
        });
      } catch { /* best effort on drain */ }
      state.makerOrder = null;
    }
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
        void tail.then(() => { if (this.reportQueues.get(positionId) === tail) this.reportQueues.delete(positionId); });
      }
    })();
  }

  private async applyUnwindReportInternal(
    positionId: string,
    report: LimitOrderReport,
    config: WickConfig,
    signal: AbortSignal,
    asterWasMaker: boolean,
  ): Promise<string> {
    const at = this.now();
    const state = this.active.get(positionId);

    const claimedDelta = this.store.tx(() => {
      const existing = this.store.getOrder(report.clientOrderId);
      const terminal = isTerminalOrderStatus(report.status);
      let mergedOrder: WickOrderRecord | null = null;
      if (existing) {
        mergedOrder = mergeOrderMonotonic(existing, {
          ...existing,
          exchangeOrderId: report.orderId || existing.exchangeOrderId,
          filledQty: report.filledQuantity,
          avgPrice: report.averagePrice ?? existing.avgPrice,
          status: report.status,
          updatedAt: at,
          closedAt: terminal ? at : null,
        });
        this.store.upsertOrder(mergedOrder);
      }
      if (state && state.makerOrder?.clientOrderId === report.clientOrderId) {
        if (terminal) {
          state.makerOrder = null;
          this.orderToPos.delete(report.clientOrderId);
        } else if (mergedOrder) {
          // Keep in-memory makerOrder status in sync (e.g., unknown -> new) to stop redundant reconcile loops (P2-3)
          state.makerOrder = mergedOrder;
        }
      }

      const delta = this.store.claimOrderFillDelta(report.clientOrderId, report.filledQuantity, at);
      if (isZero(delta)) return '0';

      const cur = this.store.getPosition(positionId);
      if (!cur) return '0';
      const avgPrice = report.averagePrice ?? report.price ?? cur.asterAvgPrice;
      const nextClosed = add(cur.asterClosedQty, delta);
      const nextAvg = weightedAvgPrice(cur.asterClosedQty, cur.asterCloseAvgPrice, delta, avgPrice);
      this.store.upsertPosition({
        ...cur,
        // Never regress a closed or attention position back to unwinding (Round-2 P0-2)
        status: cur.status === 'attention' ? 'attention' : cur.status === 'closed' ? 'closed' : 'unwinding',
        unwindingAt: cur.unwindingAt ?? at,
        asterClosedQty: nextClosed,
        asterCloseAvgPrice: nextAvg,
        updatedAt: at,
      });
      return delta;
    });

    if (isZero(claimedDelta)) return '0';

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
      await this.checkAndFinalizeClosed(positionId, asterWasMaker, signal);
    }
    return claimedDelta;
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
      const freshPos = this.store.getPosition(pos.id);
      if (!freshPos || freshPos.status === 'closed' || freshPos.status === 'attention' || freshPos.status === 'hedging') return;

      const at = this.now();
      const remainingAster = sub(freshPos.asterQty, freshPos.asterClosedQty);
      const remainingBin = sub(freshPos.binanceQty, freshPos.binanceClosedQty);
      if (cmp(remainingAster, '0') <= 0 && cmp(remainingBin, '0') <= 0 && cmp(freshPos.asterClosedQty, '0') > 0) {
        await this.checkAndFinalizeClosed(freshPos.id, config.unwindMode === 'maker_first' && !forced, signal);
        return;
      }

      // Freshness-enforced Binance book on non-forced path (P1-5 / L100)
      const binTick = this.feed.getBook(freshPos.symbol, forced ? undefined : config.bookFreshnessMs);
      const astDepth = await this.aster.depth(freshPos.symbol, 5, { signal }).catch(() => null);
      const hasAstDepth = Boolean(astDepth && astDepth.bids.length && astDepth.asks.length);
      if (!forced && (!binTick || !hasAstDepth)) return;

      const astBid = hasAstDepth ? astDepth!.bids[0]![0] : null;
      const astAsk = hasAstDepth ? astDepth!.asks[0]![0] : null;
      const binBid = binTick?.bid ?? freshPos.binanceAvgPrice ?? freshPos.asterAvgPrice;
      const binAsk = binTick?.ask ?? freshPos.binanceAvgPrice ?? freshPos.asterAvgPrice;

      const liveExitSpreadBps = astBid && astAsk
        ? (freshPos.direction === 'long_aster' ? diffBps(binAsk, astBid) : diffBps(astAsk, binBid))
        : Number.POSITIVE_INFINITY;

      const holdMs = at - freshPos.openedAt;
      const hardTimeout = holdMs >= config.maxHoldMinutes * 60_000;
      const entrySpread = freshPos.entrySpreadBps ?? 0;
      const capturedRatio = entrySpread > 0 ? (entrySpread - liveExitSpreadBps) / entrySpread : 0;
      const reverted = liveExitSpreadBps <= config.exitTargetBps || (entrySpread > 0 && capturedRatio >= config.exitCaptureRatio);

      const entry = this.getUniverseEntry(freshPos.symbol);
      let fundingExit = false;
      if (entry && entry.nextFundingTime > at && entry.nextFundingTime - at <= config.preFundingCloseMin * 60_000) {
        const netRate = freshPos.direction === 'long_aster'
          ? entry.asterFundingRatePct - entry.binanceFundingRatePct
          : entry.binanceFundingRatePct - entry.asterFundingRatePct;
        if (netRate >= 0.05) fundingExit = true;
      }

      const shouldUnwind = forced || freshPos.status === 'unwinding' || hardTimeout || reverted || fundingExit;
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
          forcedIoc: forced || hardTimeout || config.unwindMode === 'bilateral_ioc',
        };
        this.active.set(latestPos.id, state);
      }
      if (forced || hardTimeout || fundingExit) state.forcedIoc = true;

      // Shadow mode instant simulated close (transactional against latest DB row)
      if (latestPos.mode === 'shadow') {
        const astClosePx = latestPos.direction === 'long_aster' ? (astBid ?? latestPos.asterAvgPrice) : (astAsk ?? latestPos.asterAvgPrice);
        const binClosePx = latestPos.direction === 'long_aster' ? binAsk : binBid;
        const makerClose = config.unwindMode === 'maker_first' && !state.forcedIoc;
        const updatedShadow = this.store.tx(() => {
          const cur = this.store.getPosition(latestPos.id);
          if (!cur || cur.status === 'closed' || cur.status === 'attention' || cur.status === 'hedging') return false;
          this.store.upsertPosition({
            ...cur,
            status: 'unwinding',
            unwindingAt: cur.unwindingAt ?? at,
            asterClosedQty: cur.asterQty,
            asterCloseAvgPrice: astClosePx,
            binanceClosedQty: cur.binanceQty,
            binanceCloseAvgPrice: binClosePx,
            updatedAt: at,
          });
          return true;
        });
        if (updatedShadow) await this.checkAndFinalizeClosed(latestPos.id, makerClose, signal);
        return;
      }

      const makerTimedOut = at - state.startedAt >= config.makerUnwindTimeoutSec * 1_000;
      const useSchemeB = state.forcedIoc || config.unwindMode === 'bilateral_ioc' || makerTimedOut || !hasAstDepth;

      if (!useSchemeB && astBid && astAsk) {
        await this.stepSchemeAMaker(latestPos, state, astBid, astAsk, config, signal);
      } else {
        await this.executeSchemeBIoc(latestPos, state, astBid, astAsk, config, signal);
      }
    } finally {
      this.inFlightPositions.delete(pos.id);
    }
  }

  /** Reconcile an `uncertain` Aster unwind order by origClientOrderId before allowing any retry (P0-2). */
  private async reconcileUncertainAsterOrder(
    positionId: string,
    symbol: string,
    clientOrderId: string,
    config: WickConfig,
    signal: AbortSignal,
    asterWasMaker: boolean,
  ): Promise<{ settled: boolean; report: LimitOrderReport | null }> {
    for (const delay of UNCERTAIN_ASTER_BACKOFF_MS) {
      if (signal.aborted) return { settled: false, report: null };
      await this.sleep(delay, signal);
      try {
        const rep = await this.aster.queryOrder(this.asterAccountId, symbol, clientOrderId, { signal });
        if (rep) {
          await this.handleAsterUnwindUpdate(rep, config, signal, asterWasMaker);
          if (isTerminalOrderStatus(rep.status)) return { settled: true, report: rep };
          // Still open on venue -> cancel it if IOC/forced, or leave managed if maker
          if (!asterWasMaker) {
            const canceled = await this.aster.cancelOrder(this.asterAccountId, symbol, clientOrderId, {
              signal, beforeSend: () => undefined,
            }).catch(() => null);
            if (canceled && !('missing' in canceled)) {
              await this.handleAsterUnwindUpdate(canceled, config, signal, false);
              if (isTerminalOrderStatus(canceled.status)) return { settled: true, report: canceled };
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
      await this.checkAndFinalizeClosed(pos.id, true, signal);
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
      await this.checkAndFinalizeClosed(pos.id, true, signal);
      return;
    }

    const targetPrice = closeSide === 'sell' ? astAsk : astBid;

    // If a previous maker order is `unknown`, reconcile it before doing anything else (P0-2)
    if (state.makerOrder && state.makerOrder.status === 'unknown') {
      const rec = await this.reconcileUncertainAsterOrder(pos.id, pos.symbol, state.makerOrder.clientOrderId, config, signal, true);
      if (!rec.settled || !rec.report || isTerminalOrderStatus(rec.report.status)) {
        if (rec.settled) state.makerOrder = null;
        return;
      }
    }

    // Reprice every 2s if resting order moved away from top of book
    if (state.makerOrder) {
      if (cmp(state.makerOrder.price, targetPrice) === 0 || at - state.lastRepriceAt < MAKER_REPRICE_MS) return;
      const old = state.makerOrder;
      try {
        const canceled = await this.aster.cancelOrder(this.asterAccountId, old.symbol, old.clientOrderId, {
          signal,
          beforeSend: () => {
            const dbOrd = this.store.getOrder(old.clientOrderId) ?? old;
            if (!isTerminalOrderStatus(dbOrd.status)) {
              this.store.upsertOrder({ ...dbOrd, status: 'canceling', updatedAt: this.now() });
            }
          },
        });
        if (!('missing' in canceled)) {
          await this.handleAsterUnwindUpdate(canceled, config, signal, true);
        } else {
          // -2011: query without swallowing error (P0-5)
          const q = await this.aster.queryOrder(this.asterAccountId, old.symbol, old.clientOrderId, { signal });
          if (q) {
            await this.handleAsterUnwindUpdate(q, config, signal, true);
          } else {
            this.store.upsertOrder(mergeOrderMonotonic(this.store.getOrder(old.clientOrderId), {
              ...old, status: 'canceled', updatedAt: this.now(), closedAt: this.now(),
            }));
            state.makerOrder = null;
          }
        }
      } catch {
        // Leave makerOrder in place until confirmed canceled
      }
      return; // Phase A -> Phase B
    }

    const clientOrderId = makeUnwindOrderId();
    const rec: WickOrderRecord = {
      clientOrderId,
      exchangeOrderId: null,
      mode: 'live',
      symbol: curPos.symbol,
      role: 'unwind',
      tier: 0,
      side: closeSide,
      price: priceAtOffsetBps(targetPrice, 0, rules.tickSize, closeSide === 'sell' ? 'ceil' : 'floor'),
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
            this.store.upsertOrder(rec);
            this.orderToPos.set(clientOrderId, curPos.id);
            state.makerOrder = rec;
            state.lastRepriceAt = at;
            persisted = true;
          },
        },
      );
      await this.handleAsterUnwindUpdate(rep, config, signal, true);
    } catch (error) {
      if (error instanceof AsterOrderError && error.kind === 'rejected') {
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
        this.store.upsertOrder(mergeOrderMonotonic(this.store.getOrder(clientOrderId), unk));
        state.makerOrder = unk;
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
    // 1. Reconcile any unknown maker order, then cancel resting maker unwind and require terminal confirmation (P2-3)
    if (state.makerOrder && state.makerOrder.status === 'unknown') {
      const rec = await this.reconcileUncertainAsterOrder(pos.id, pos.symbol, state.makerOrder.clientOrderId, config, signal, false);
      if (!rec.settled) return;
      if (!rec.report || isTerminalOrderStatus(rec.report.status)) {
        state.makerOrder = null;
      }
    }
    if (state.makerOrder) {
      const old = state.makerOrder;
      try {
        const res = await this.aster.cancelOrder(this.asterAccountId, old.symbol, old.clientOrderId, {
          signal,
          beforeSend: () => {
            const dbOrd = this.store.getOrder(old.clientOrderId) ?? old;
            if (!isTerminalOrderStatus(dbOrd.status)) {
              this.store.upsertOrder({ ...dbOrd, status: 'canceling', updatedAt: this.now() });
            }
          },
        });
        let confirmedTerminal = false;
        if (!('missing' in res)) {
          await this.handleAsterUnwindUpdate(res, config, signal, false);
          confirmedTerminal = isTerminalOrderStatus(res.status);
        } else {
          const q = await this.aster.queryOrder(this.asterAccountId, old.symbol, old.clientOrderId, { signal });
          if (q) {
            await this.handleAsterUnwindUpdate(q, config, signal, false);
            confirmedTerminal = isTerminalOrderStatus(q.status);
          } else {
            this.store.upsertOrder(mergeOrderMonotonic(this.store.getOrder(old.clientOrderId), {
              ...old, status: 'canceled', updatedAt: this.now(), closedAt: this.now(),
            }));
            confirmedTerminal = true;
          }
        }
        if (!confirmedTerminal) {
          this.escalateAttention(pos.id, `强平前撤回 Aster Maker 挂单 ${old.clientOrderId} 未获终态确认，已停机防重复平仓`);
          return;
        }
        state.makerOrder = null;
        this.orderToPos.delete(old.clientOrderId);
      } catch (error) {
        this.escalateAttention(pos.id, `强平前撤回 Aster Maker 挂单 ${old.clientOrderId} 失败：${sanitizeErrorText(error)}`);
        return;
      }
    }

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
                this.store.upsertOrder(rec);
                this.orderToPos.set(clientOrderId, latest.id);
                persisted = true;
              },
            })
          : await this.aster.placeMarket(this.asterAccountId, {
              clientOrderId, symbol: latest.symbol, side: closeSide, positionSide: 'BOTH', reduceOnly: true, quantity: toClose,
            }, {
              signal,
              beforeSend: () => {
                this.store.upsertOrder(rec);
                this.orderToPos.set(clientOrderId, latest.id);
                persisted = true;
              },
            });

        // Unified transactional accounting + exact gap Binance follow (NO double accounting or double Binance unwind! P0-2)
        await this.handleAsterUnwindUpdate(rep, config, signal, false);
      } catch (error) {
        if (error instanceof AsterOrderError && error.kind === 'rejected') {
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
      await this.checkAndFinalizeClosed(finalPos.id, false, signal);
    }
  }

  private async checkAndFinalizeClosed(positionId: string, asterWasMakerClose: boolean, signal: AbortSignal): Promise<void> {
    const pre = this.store.getPosition(positionId);
    if (!pre || pre.status === 'closed' || pre.status === 'attention' || pre.status === 'hedging') return;
    // Require actual closing volume before finalizing (P1-5)
    if (isZero(pre.asterClosedQty)) return;
    const preRemAstUsd = Math.max(0, Number(sub(pre.asterQty, pre.asterClosedQty))) * Number(pre.asterAvgPrice);
    const preRemBinUsd = Math.max(0, Number(sub(pre.binanceQty, pre.binanceClosedQty))) * Number(pre.binanceAvgPrice ?? pre.asterAvgPrice);
    if (preRemAstUsd >= 15 || preRemBinUsd >= 15) return;

    // Confirm any resting maker unwind order is terminal BEFORE finalizing closed (Round-2 P0-2b / P1-5)
    const state = this.active.get(positionId);
    if (state?.makerOrder) {
      const old = state.makerOrder;
      try {
        const res = await this.aster.cancelOrder(this.asterAccountId, old.symbol, old.clientOrderId, {
          signal,
          beforeSend: () => {
            const dbOrd = this.store.getOrder(old.clientOrderId) ?? old;
            if (!isTerminalOrderStatus(dbOrd.status)) {
              this.store.upsertOrder({ ...dbOrd, status: 'canceling', updatedAt: this.now() });
            }
          },
        });
        if (!('missing' in res)) {
          if (!isTerminalOrderStatus(res.status)) return;
          // Persist confirmed terminal cancel + closedAt so wk-u* never lingers in listActiveOrders('live') (Round-3 P2-1)
          const doneAt = this.now();
          this.store.upsertOrder(mergeOrderMonotonic(this.store.getOrder(old.clientOrderId), {
            ...old,
            exchangeOrderId: res.orderId || old.exchangeOrderId,
            filledQty: res.filledQuantity,
            avgPrice: res.averagePrice ?? old.avgPrice,
            status: res.status,
            updatedAt: doneAt,
            closedAt: doneAt,
          }));
        } else {
          const q = await this.aster.queryOrder(this.asterAccountId, old.symbol, old.clientOrderId, { signal });
          if (q && !isTerminalOrderStatus(q.status)) return;
          this.store.upsertOrder(mergeOrderMonotonic(this.store.getOrder(old.clientOrderId), {
            ...old,
            ...(q ? { exchangeOrderId: q.orderId || old.exchangeOrderId, filledQty: q.filledQuantity, avgPrice: q.averagePrice ?? old.avgPrice, status: q.status } : { status: 'canceled' as const }),
            updatedAt: this.now(),
            closedAt: this.now(),
          }));
        }
        if (state.makerOrder?.clientOrderId === old.clientOrderId) {
          state.makerOrder = null;
          this.orderToPos.delete(old.clientOrderId);
        }
      } catch {
        // Cannot confirm maker order is canceled -> defer finalizing so dust fills cannot reopen a closed position
        return;
      }
    }

    const at = this.now();
    // Atomic re-check & finalize inside SQLite tx so concurrent callers never double-close or overwrite fresh fills (Round-2 P0-2b)
    const closed = this.store.tx((): WickPositionRecord | null => {
      const cur = this.store.getPosition(positionId);
      if (!cur || cur.status === 'closed' || cur.status === 'attention' || cur.status === 'hedging') return null;
      if (isZero(cur.asterClosedQty)) return null;
      const remAstUsd = Math.max(0, Number(sub(cur.asterQty, cur.asterClosedQty))) * Number(cur.asterAvgPrice);
      const remBinUsd = Math.max(0, Number(sub(cur.binanceQty, cur.binanceClosedQty))) * Number(cur.binanceAvgPrice ?? cur.asterAvgPrice);
      if (remAstUsd >= 15 || remBinUsd >= 15) return null;
      const pnl = computePositionPnl(cur, asterWasMakerClose);
      const next: WickPositionRecord = {
        ...cur,
        status: 'closed',
        exitSpreadBps: pnl.exitSpreadBps,
        realizedPnlUsd: pnl.realizedPnlUsd,
        feesUsd: pnl.feesUsd,
        netPnlUsd: pnl.netPnlUsd,
        closedAt: at,
        updatedAt: at,
      };
      this.store.upsertPosition(next);
      return next;
    });
    if (!closed) return;

    this.active.delete(positionId);
    try { this.onPositionClosed?.(closed); } catch { /* ignore */ }
    this.onAlert(
      'progress',
      `【Aster 接针平仓完成】${closed.mode === 'shadow' ? '[影子] ' : ''}${closed.symbol} 净盈亏 $${Number(closed.netPnlUsd ?? '0').toFixed(2)}（毛利 $${Number(closed.realizedPnlUsd ?? '0').toFixed(2)}，费用 $${Number(closed.feesUsd ?? '0').toFixed(2)}，持仓 ${Math.round((at - closed.openedAt) / 1000)}s）`,
    );
  }

  private escalateAttention(positionId: string, reason: string): void {
    const cur = this.store.getPosition(positionId);
    if (!cur) return;
    const safeReason = sanitizeErrorText(reason);
    this.store.upsertPosition({
      ...cur,
      status: 'attention',
      attentionReason: safeReason,
      updatedAt: this.now(),
    });
    this.active.delete(positionId);
    this.onHaltRequired(safeReason, positionId);
    this.onAlert('fault', `【Aster 接针平仓异常】${cur.symbol}：${safeReason}；已切换 halted，请人工核对两所仓位`);
  }
}
