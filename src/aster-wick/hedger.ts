// Millisecond Binance hedge & unwind leg executor for aster-wick (R3 core).
// Enforces:
// - Durable SQLite transactional fill deduplication via `wick_orders.accounted_qty` (P0-1)
// - Immediate transactional accrual of partial/recovered Binance fills into `wick_positions` (P0-3)
// - Persist-before-send transactional write of `wick_hedges(status='inflight')` (L095 / L212)
// - Risk-reducing 3-step graded IOC -> MARKET fallback clamped to maxMarketQty (L084 / P0-3)
// - Strict L039/L091/L092/L093 unknown-order verification requiring >= requestValidityMs + 2 consecutive clean null reads + openOrders & position check
import { randomBytes, randomUUID } from 'node:crypto';
import { anySignal } from '../any-signal.mjs';
import { VenueError, type OrderReport, type OrderRequest, type VenueConnector } from '../connector.ts';
import type { AccountBinding } from '../contracts.ts';
import { add, cmp, decimal, floorToStep, isZero, min, mul, sub } from '../decimal.ts';
import type { BinanceBookFeed } from './binance-feed.ts';
import { mergeOrderMonotonic, type QuoterFillEvent } from './quoter.ts';
import type { WickStore } from './store.ts';
import { pnlForPosition } from './pnl.ts';
import {
  accrueFill,
  diffBps,
  priceAtOffsetBps,
  sanitizeErrorText,
  weightedAvgPrice,
  WICK_HEDGE_PREFIX,
  type SymbolContractRules,
  type WickConfig,
  type WickHedgeRecord,
  type WickHedgeRole,
  type WickPositionRecord,
  type WickRecordingEventInput,
} from './types.ts';

const UNKNOWN_BACKOFF_MS = [1_500, 2_500, 3_500, 4_000, 4_500, 5_000, 5_000];
const UNKNOWN_MAX_ELAPSED_MS = 30_000;
const BINANCE_TAKER_FEE_RATE = 0.0004;

export interface HedgerDeps {
  binance: VenueConnector;
  binanceBinding: AccountBinding;
  feed: BinanceBookFeed;
  store: WickStore;
  getRules: (symbol: string) => SymbolContractRules | undefined;
  onPositionRepriced?: (pos: WickPositionRecord) => void;
  onFillOpened?: (symbol: string, side: 'buy' | 'sell') => void;
  onRecordEvent?: (ev: WickRecordingEventInput) => void;
  onHaltRequired: (reason: string, positionId: string) => void;
  onAlert: (category: 'fault' | 'progress', text: string) => void;
  now?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

export interface HedgeLegOutcome {
  ok: boolean;
  filledQty: string;
  avgPrice: string | null;
  remainingQty: string;
  attentionReason: string | null;
}

export interface RecoveryReport {
  checked: number;
  resolved: number;
  attentionCount: number;
  requiresHalt: boolean;
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const sig = anySignal([signal], ms);
    sig.addEventListener('abort', () => resolve(), { once: true });
  });
}

function makeHedgeOrderId(role: WickHedgeRole, attempt: number): string {
  return `${WICK_HEDGE_PREFIX}${role === 'hedge' ? 'h' : 'u'}${attempt}-${randomBytes(5).toString('hex')}`;
}

export class WickHedger {
  private readonly binance: VenueConnector;
  private readonly binanceBinding: AccountBinding;
  private readonly feed: BinanceBookFeed;
  private readonly store: WickStore;
  private readonly getRules: (symbol: string) => SymbolContractRules | undefined;
  private readonly onPositionRepriced?: (pos: WickPositionRecord) => void;
  private readonly onFillOpened?: (symbol: string, side: 'buy' | 'sell') => void;
  private readonly onRecordEvent?: (ev: WickRecordingEventInput) => void;
  private readonly onHaltRequired: (reason: string, positionId: string) => void;
  private readonly onAlert: (category: 'fault' | 'progress', text: string) => void;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;

  /** Per-symbol single-flight queue to serialize partial fills, hedges & unwind legs. */
  private readonly queues = new Map<string, Promise<void>>();
  private inFlightCount = 0;
  private verifiedAccount: Promise<void> | null = null;

  constructor(deps: HedgerDeps) {
    this.binance = deps.binance;
    this.binanceBinding = deps.binanceBinding;
    this.feed = deps.feed;
    this.store = deps.store;
    this.getRules = deps.getRules;
    this.onFillOpened = deps.onFillOpened;
    this.onPositionRepriced = deps.onPositionRepriced;
    this.onRecordEvent = deps.onRecordEvent;
    this.onHaltRequired = deps.onHaltRequired;
    this.onAlert = deps.onAlert;
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? defaultSleep;
  }

  activeInFlightCount(): number {
    return this.inFlightCount;
  }

  // Each service generation has its own connector and immutable credentials. Failed reads may be retried.
  verifyBinanceAccount(symbol: string, signal: AbortSignal): Promise<void> {
    if (!this.verifiedAccount) {
      const snapshot = this.binance.accountBalance
        ? this.binance.accountBalance(this.binanceBinding, { signal })
        : this.binance.account(this.binanceBinding, [symbol], { signal });
      this.verifiedAccount = snapshot.then(row => {
        if (row.venue !== 'binance' || row.accountId !== this.binanceBinding.accountId) {
          throw new Error('Binance 签名读取的账户与接针账本绑定不一致');
        }
      }).catch(error => { this.verifiedAccount = null; throw error; });
    }
    return this.verifiedAccount;
  }

  /** Enqueue one Aster catch fill event onto the symbol's single-flight hedge queue. */
  handleAsterFill(fill: QuoterFillEvent, config: WickConfig, signal: AbortSignal): Promise<WickPositionRecord | null> {
    return this.enqueueSymbol(fill.symbol, () => this.processAsterFill(fill, config, signal));
  }

  /** Execute a Binance reduceOnly unwind leg for an existing position (used by Unwinder). */
  executeBinanceUnwind(
    positionId: string,
    qty: string,
    config: WickConfig,
    signal: AbortSignal,
    triggerAt = this.now(),
  ): Promise<HedgeLegOutcome> {
    const pos = this.store.getPosition(positionId);
    if (!pos) return Promise.resolve({ ok: false, filledQty: '0', avgPrice: null, remainingQty: qty, attentionReason: '仓位不存在' });
    return this.enqueueSymbol(pos.symbol, () => this.runBinanceUnwind(positionId, qty, config, signal, triggerAt));
  }

  /** Cold-start recovery: verify all persisted `inflight`/`unknown` Binance legs before any quoting. */
  async recoverUnsettledHedges(signal: AbortSignal): Promise<RecoveryReport> {
    const unsettled = this.store.listUnsettledHedges();
    let resolved = 0;
    let attentionCount = 0;

    for (const hedge of unsettled) {
      if (signal.aborted) break;
      if (hedge.mode === 'shadow') {
        this.store.updateHedge({ ...hedge, status: 'canceled', ackAt: this.now(), error: '冷启动清理未结影子对冲' });
        resolved++;
        continue;
      }

      const pos = this.store.getPosition(hedge.positionId);
      if (!pos) {
        attentionCount++;
        this.onHaltRequired('未结 Binance 委托缺少关联仓位，须核对原单', hedge.positionId);
        continue;
      }

      await this.verifyBinanceAccount(hedge.symbol, signal);
      const orderReq = this.reconstructOrderRequest(hedge, pos);
      const outcome = await this.reconcileUnknownHedge(hedge, orderReq, pos.id, signal, true);
      if (outcome.settled) {
        resolved++;
      } else {
        attentionCount++;
        this.escalateAttention(pos.id, outcome.reason ?? `冷启动核验对冲单 ${hedge.clientOrderId} 无法确认结果`);
      }
    }

    for (const pos of this.store.listActivePositions('live')) {
      if (pos.status === 'attention') {
        attentionCount++;
      } else if (pos.status === 'hedging') {
        const gap = sub(pos.asterQty, pos.binanceQty);
        const gapUsd = Math.max(0, Number(gap)) * Number(pos.asterAvgPrice);
        if (gapUsd >= 5 || isZero(pos.binanceQty)) {
          attentionCount++;
          this.escalateAttention(pos.id, `冷启动发现未对冲裸露仓位 ${pos.symbol} 净差 ${gap}（约 $${gapUsd.toFixed(1)}）`);
        } else {
          // Recovered Binance hedge covered the position -> promote to hedged so Unwinder manages exits (Round-2 P1-1)
          const at = this.now();
          this.store.upsertPosition({ ...pos, status: 'hedged', hedgedAt: pos.hedgedAt ?? at, updatedAt: at });
        }
      }
    }

    return {
      checked: unsettled.length,
      resolved,
      attentionCount,
      requiresHalt: attentionCount > 0,
    };
  }

  private enqueueSymbol<T>(symbol: string, work: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(symbol) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const tail = prev.then(() => gate, () => gate);
    this.queues.set(symbol, tail);

    return (async () => {
      await prev;
      this.inFlightCount++;
      try {
        return await work();
      } finally {
        this.inFlightCount = Math.max(0, this.inFlightCount - 1);
        release();
        void tail.then(() => {
          if (this.queues.get(symbol) === tail) this.queues.delete(symbol);
        });
      }
    })();
  }

  private async processAsterFill(fill: QuoterFillEvent, config: WickConfig, signal: AbortSignal): Promise<WickPositionRecord | null> {
    const direction = fill.side === 'buy' ? 'long_aster' : 'short_aster';
    const at = this.now();

    // Preserve the observation even if accounting lacks evidence. Cold start can recover a terminal
    // catch order whose WS callback had only reached this point before the process stopped.
    const prior = this.store.getOrder(fill.clientOrderId);
    if (prior && (prior.symbol !== fill.symbol || prior.side !== fill.side || prior.mode !== fill.mode || prior.role !== 'catch' ||
        (fill.quantity !== undefined && cmp(prior.qty, fill.quantity) !== 0) ||
        (prior.exchangeOrderId !== null && fill.exchangeOrderId !== null && prior.exchangeOrderId !== fill.exchangeOrderId))) {
      throw new Error('接针成交与持久化原单身份不一致');
    }
    const reportAt = fill.reportAt ?? fill.tradeTime;
    const observed = mergeOrderMonotonic(prior, {
      clientOrderId: fill.clientOrderId, exchangeOrderId: fill.exchangeOrderId, mode: fill.mode,
      symbol: fill.symbol, role: 'catch', tier: prior?.tier ?? 1, side: fill.side,
      price: prior?.price ?? fill.avgPrice ?? '0', qty: prior?.qty ?? fill.quantity ?? fill.filledQty,
      filledQty: fill.filledQty, avgPrice: fill.avgPrice, reportAt, statusAt: fill.statusAt === undefined ? reportAt : fill.statusAt, orderType: 'GTX',
      anchorPrice: prior?.anchorPrice ?? fill.avgPrice ?? '0', targetBps: prior?.targetBps ?? 0,
      status: fill.status, positionId: prior?.positionId ?? null, createdAt: prior?.createdAt ?? at, updatedAt: at,
      closedAt: ['filled', 'canceled', 'expired', 'rejected'].includes(fill.status) ? at : null,
    });
    this.store.upsertOrder(observed);
    if (fill.mode === 'live') await this.verifyBinanceAccount(fill.symbol, signal);
    const claimed = this.store.tx(() => {
      const delta = this.store.claimOrderFill(observed, observed.filledQty, observed.avgPrice, observed.reportAt ?? reportAt);
      if (!delta) return null;
      const existing = observed.positionId ? this.store.getPosition(observed.positionId) :
        this.store.listActivePositions(fill.mode).find(p => p.symbol === fill.symbol && p.direction === direction && (p.status === 'hedging' || p.status === 'hedged'));
      if (observed.positionId && !existing) throw new Error('接针单关联仓位缺失');
      const amount = accrueFill(existing?.asterQty ?? '0', existing?.asterAvgPrice ?? null, existing?.asterNotional, delta.qty, delta.notional);
      let target: WickPositionRecord;
      if (existing) {
        const repriced = isZero(delta.qty);
        const managed = existing.status === 'hedging' || existing.status === 'hedged';
        target = {
          ...existing,
          status: repriced ? existing.status : managed ? 'hedging' : 'attention',
          attentionReason: repriced || managed ? existing.attentionReason : '原接针单在仓位平仓或待核对后收到成交变更，请核对双腿',
          netPnlUsd: repriced ? existing.netPnlUsd : null,
          asterQty: amount.qty,
          asterNotional: amount.notional,
          asterAvgPrice: amount.avg,
          residualQty: sub(amount.qty, existing.binanceQty),
          entrySpreadBps: existing.binanceAvgPrice === null ? null : Number((direction === 'long_aster'
            ? diffBps(existing.binanceAvgPrice, amount.avg) : diffBps(amount.avg, existing.binanceAvgPrice)).toFixed(2)),
          updatedAt: at,
        };
        if (repriced && existing.status === 'closed' && existing.netPnlUsd !== null) {
          Object.assign(target, pnlForPosition(this.store, target));
        }
      } else {
        target = {
          id: randomUUID(),
          mode: fill.mode,
          symbol: fill.symbol,
          direction,
          status: 'hedging',
          asterQty: amount.qty,
          asterNotional: amount.notional,
          asterAvgPrice: amount.avg,
          asterClosedQty: '0',
          asterCloseAvgPrice: null,
          binanceQty: '0',
          binanceAvgPrice: null,
          binanceClosedQty: '0',
          binanceCloseAvgPrice: null,
          residualQty: amount.qty,
          entrySpreadBps: null,
          exitSpreadBps: null,
          realizedPnlUsd: null,
          feesUsd: null,
          netPnlUsd: null,
          openedAt: at,
          hedgedAt: null,
          unwindingAt: null,
          closedAt: null,
          attentionReason: null,
          updatedAt: at,
        };
      }
      this.store.upsertPosition(target);
      if (!observed.positionId) {
        // Targeted column update avoids overwriting freshly claimed filled_qty/accounted_qty (Round-2 P2-1)
        this.store.bindOrderPosition(fill.clientOrderId, target.id, at);
      }
      return { target, deltaQty: delta.qty };
    });

    if (!claimed) return null; // Already durably accounted (duplicate WS/REST replay)

    const { target } = claimed;
    if (isZero(claimed.deltaQty)) {
      if (target.status === 'closed' && target.netPnlUsd !== null) this.onPositionRepriced?.(target);
      return target;
    }
    if (target.status === 'attention') return this.escalateAttention(target.id, target.attentionReason!);
    if (this.store.listUnsettledHedges().some(h => h.positionId === target.id)) {
      return this.escalateAttention(target.id, '原 Binance 对冲单仍未结清，请核对原单');
    }

    try { this.onFillOpened?.(fill.symbol, fill.side); } catch { /* ignore */ }

    const needToHedge = sub(target.asterQty, target.binanceQty);
    if (cmp(needToHedge, '0') <= 0) {
      const done: WickPositionRecord = { ...target, status: 'hedged', hedgedAt: target.hedgedAt ?? at, updatedAt: at };
      this.store.upsertPosition(done);
      return done;
    }

    const binanceSide: 'buy' | 'sell' = direction === 'long_aster' ? 'sell' : 'buy';
    const binancePositionSide: 'long' | 'short' = direction === 'long_aster' ? 'short' : 'long';

    const outcome = await this.executeBinanceLeg({
      positionId: target.id,
      symbol: target.symbol,
      mode: target.mode,
      direction: target.direction,
      asterAvgPrice: target.asterAvgPrice,
      role: 'hedge',
      side: binanceSide,
      positionSide: binancePositionSide,
      reduceOnly: false,
      targetQty: needToHedge,
      config,
      fillTriggerAt: fill.tradeTime,
      wsReceivedAt: fill.receivedAt,
      signal,
    });

    const latest = this.store.getPosition(target.id) ?? target;
    const nowAt = this.now();

    if (!outcome.ok) {
      return this.escalateAttention(latest.id, outcome.attentionReason ?? 'Binance 同步对冲未完成');
    }

    // Finalize hedged status using the already-accrued DB values
    const updated = this.store.tx(() => {
      const cur = this.store.getPosition(latest.id) ?? latest;
      const residual = sub(cur.asterQty, cur.binanceQty);
      const positiveResidual = cmp(residual, '0') > 0 ? residual : '0';
      const entrySpreadBps = cur.binanceAvgPrice
        ? Number((direction === 'long_aster'
          ? diffBps(cur.binanceAvgPrice, cur.asterAvgPrice)
          : diffBps(cur.asterAvgPrice, cur.binanceAvgPrice)).toFixed(2))
        : cur.entrySpreadBps;

      // P0-3: never leave a live position with zero Binance hedge permanently stuck in 'hedging'
      if (isZero(cur.binanceQty)) {
        const attn: WickPositionRecord = {
          ...cur,
          residualQty: positiveResidual,
          status: 'attention',
          attentionReason: `成交量 ${cur.asterQty} 低于 Binance 最小下单门槛，无法自动对冲，请人工平清 Aster 零碎仓位`,
          updatedAt: nowAt,
        };
        this.store.upsertPosition(attn);
        return attn;
      }

      const residualUsd = Number(positiveResidual) * Number(cur.asterAvgPrice);
      const isDust = residualUsd < 25;
      const nextPos: WickPositionRecord = {
        ...cur,
        residualQty: positiveResidual,
        entrySpreadBps,
        status: isDust ? 'hedged' : 'attention',
        hedgedAt: isDust ? (cur.hedgedAt ?? nowAt) : cur.hedgedAt,
        attentionReason: isDust ? cur.attentionReason : `对冲后仍剩余未对冲敞口 ${positiveResidual}（约 $${residualUsd.toFixed(1)}）`,
        updatedAt: nowAt,
      };
      this.store.upsertPosition(nextPos);
      return nextPos;
    });

    if (updated.status === 'attention') {
      this.onHaltRequired(updated.attentionReason ?? '存在未对冲裸露仓位', updated.id);
      this.onAlert('fault', `【Aster 接针异常转人工】仓位 ${updated.symbol}：${sanitizeErrorText(updated.attentionReason)}`);
    } else if (updated.status === 'hedged') {
      this.onAlert(
        'progress',
        `【Aster 接针已对冲】${updated.mode === 'shadow' ? '[影子] ' : ''}${updated.symbol} ${updated.direction === 'long_aster' ? '接多/空BN' : '接空/多BN'} 数量 ${updated.binanceQty}，入场毛价差 ${updated.entrySpreadBps ?? '-'} bps`,
      );
    }
    return updated;
  }

  private async runBinanceUnwind(
    positionId: string,
    qty: string,
    config: WickConfig,
    signal: AbortSignal,
    triggerAt: number,
  ): Promise<HedgeLegOutcome> {
    const pos = this.store.getPosition(positionId);
    if (!pos) return { ok: false, filledQty: '0', avgPrice: null, remainingQty: qty, attentionReason: '仓位不存在' };
    const gap = sub(min(pos.asterClosedQty, pos.binanceQty), pos.binanceClosedQty);
    if (cmp(gap, '0') <= 0) return { ok: true, filledQty: '0', avgPrice: null, remainingQty: '0', attentionReason: null };
    if (pos.status === 'attention' || pos.status === 'closed' || this.store.listUnsettledHedges().some(h => h.positionId === positionId)) {
      return { ok: false, filledQty: '0', avgPrice: null, remainingQty: qty, attentionReason: '原单或仓位仍待核对' };
    }
    qty = min(qty, gap);
    const side: 'buy' | 'sell' = pos.direction === 'long_aster' ? 'buy' : 'sell';
    const positionSide: 'long' | 'short' = pos.direction === 'long_aster' ? 'short' : 'long';

    const outcome = await this.executeBinanceLeg({
      positionId: pos.id,
      symbol: pos.symbol,
      mode: pos.mode,
      direction: pos.direction,
      asterAvgPrice: pos.asterAvgPrice,
      role: 'unwind',
      side,
      positionSide,
      reduceOnly: true,
      targetQty: qty,
      config,
      fillTriggerAt: triggerAt,
      wsReceivedAt: triggerAt,
      signal,
    });

    if (!outcome.ok) {
      this.escalateAttention(positionId, outcome.attentionReason ?? 'Binance 减仓平仓失败');
    }
    return outcome;
  }

  private async resolveStepRules(symbol: string, signal: AbortSignal): Promise<{ tickSize: string; qtyStep: string; minQty: string; maxQty: string; maxMarketQty: string; minNotional: string }> {
    const cached = this.getRules(symbol);
    if (cached) {
      return {
        tickSize: cached.binanceTickSize,
        qtyStep: cached.binanceQtyStep,
        minQty: cached.binanceMinQty,
        maxQty: cached.binanceMaxQty,
        maxMarketQty: cached.binanceMaxMarketQty,
        minNotional: cached.binanceMinNotional,
      };
    }
    const inst = await this.binance.instrument(symbol, { signal });
    const maxMarketQty = inst.maxMarketQuantity ?? inst.maxQuantity;
    return {
      tickSize: inst.tickSize,
      qtyStep: inst.quantityStep,
      minQty: inst.minQuantity,
      maxQty: inst.maxQuantity,
      maxMarketQty: cmp(maxMarketQty, inst.maxQuantity) <= 0 ? maxMarketQty : inst.maxQuantity,
      minNotional: inst.minNotional,
    };
  }

  private async readFreshBinanceQuote(
    symbol: string,
    config: WickConfig,
    signal: AbortSignal,
    forceRest = false,
  ): Promise<{ bid: string; ask: string; spreadBps: number }> {
    if (!forceRest) {
      const ws = this.feed.getFreshBook(symbol, Math.max(3_000, config.bookFreshnessMs), config.symbolBookFreshnessMs);
      if (ws) return { bid: ws.bid, ask: ws.ask, spreadBps: ws.spreadBps };
    }
    const q = await this.binance.quote(symbol, { signal });
    return { bid: q.bid, ask: q.ask, spreadBps: diffBps(q.ask, q.bid) };
  }

  /** filledQty and accountedNotional are the per-clientOrderId quantity and amount checkpoints.
   * Both are committed with the position. An observed nonterminal report remains queryable on restart. */
  private settleBinanceReport(clientOrderId: string, report: OrderReport): WickHedgeRecord {
    return this.store.tx(() => {
      const hedge = this.store.getHedge(clientOrderId);
      if (!hedge || report.clientOrderId !== clientOrderId || report.symbol !== hedge.symbol ||
          report.side !== hedge.side || cmp(report.quantity, hedge.qty) !== 0 ||
          (hedge.remoteId !== null && hedge.remoteId !== report.remoteId)) throw new Error('Binance 回报与原委托身份不符');
      const cur = this.store.getPosition(hedge.positionId);
      if (!cur || hedge.accountedNotional == null) throw new Error('Binance 委托缺少仓位或逐单记账依据');
      if (hedge.status !== 'inflight' && hedge.status !== 'unknown') return hedge;
      const qty = decimal(report.filledQuantity, 'nonnegative');
      if (cmp(qty, hedge.qty) > 0 || cmp(qty, hedge.filledQty) < 0) throw new Error('Binance 累计成交数量倒退或超量');
      const avg = isZero(qty) ? null : decimal(report.averagePrice, 'positive');
      const amount = avg ? mul(qty, avg) : '0';
      const dq = sub(qty, hedge.filledQty);
      const dn = sub(amount, hedge.accountedNotional);
      if (!isZero(dq) && cmp(dn, '0') <= 0) throw new Error('Binance 新增成交的金额无效');
      const at = this.now();
      const next: WickHedgeRecord = {
        ...hedge, filledQty: qty, avgPrice: avg, accountedNotional: amount, ackAt: at, remoteId: report.remoteId,
        feeUsd: avg ? (Number(amount) * BINANCE_TAKER_FEE_RATE).toFixed(4) : null, error: null,
        status: !report.terminal ? 'unknown' : report.status === 'filled' ? 'filled' :
          !isZero(qty) ? 'partial' : report.status === 'rejected' ? 'rejected' : 'canceled',
      };
      this.store.updateHedge(next);
      if (!isZero(dq) || !isZero(dn)) {
        if (hedge.role === 'hedge') {
          const total = accrueFill(cur.binanceQty, cur.binanceAvgPrice, cur.binanceNotional, dq, dn);
          const residual = sub(cur.asterQty, total.qty);
          this.store.upsertPosition({ ...cur, binanceQty: total.qty, binanceAvgPrice: total.avg, binanceNotional: total.notional,
            residualQty: residual,
            entrySpreadBps: Number((cur.direction === 'long_aster' ? diffBps(total.avg, cur.asterAvgPrice) : diffBps(cur.asterAvgPrice, total.avg)).toFixed(2)),
            updatedAt: at });
        } else {
          const total = accrueFill(cur.binanceClosedQty, cur.binanceCloseAvgPrice, cur.binanceCloseNotional, dq, dn);
          this.store.upsertPosition({ ...cur, binanceClosedQty: total.qty, binanceCloseAvgPrice: total.avg,
            binanceCloseNotional: total.notional, updatedAt: at });
        }
      }
      return next;
    });
  }

  private async executeBinanceLeg(params: {
    positionId: string;
    symbol: string;
    mode: WickPositionRecord['mode'];
    direction: WickPositionRecord['direction'];
    asterAvgPrice: string;
    role: WickHedgeRole;
    side: 'buy' | 'sell';
    positionSide: 'long' | 'short';
    reduceOnly: boolean;
    targetQty: string;
    config: WickConfig;
    fillTriggerAt: number;
    wsReceivedAt: number;
    signal: AbortSignal;
  }): Promise<HedgeLegOutcome> {
    const { positionId, symbol, mode, asterAvgPrice, role, side, positionSide, reduceOnly, targetQty, config, fillTriggerAt, wsReceivedAt, signal } = params;
    const prepStart = this.now();

    let rules: { tickSize: string; qtyStep: string; minQty: string; maxQty: string; maxMarketQty: string; minNotional: string };
    try {
      if (mode === 'live') await this.verifyBinanceAccount(symbol, signal);
      rules = await this.resolveStepRules(symbol, signal);
    } catch (error) {
      return {
        ok: false,
        filledQty: '0',
        avgPrice: null,
        remainingQty: targetQty,
        attentionReason: `无法核实 Binance 账户或合约规则：${sanitizeErrorText(error)}`,
      };
    }

    let remaining = floorToStep(targetQty, rules.qtyStep);
    if (isZero(remaining) || cmp(remaining, rules.minQty) < 0) {
      return { ok: true, filledQty: '0', avgPrice: null, remainingQty: targetQty, attentionReason: null };
    }

    // Shadow mode: instant zero-order simulated fill from live Binance book
    if (mode === 'shadow') {
      const book = await this.readFreshBinanceQuote(symbol, config, signal).catch(() => ({
        bid: asterAvgPrice,
        ask: asterAvgPrice,
        spreadBps: 2,
      }));
      const baseRef = side === 'buy' ? book.ask : book.bid;
      const simSlipBps = 2;
      const simAvg = priceAtOffsetBps(baseRef, side === 'buy' ? simSlipBps : -simSlipBps, rules.tickSize, side === 'buy' ? 'ceil' : 'floor');
      const sentAt = this.now();
      const notional = Number(mul(remaining, simAvg));
      const feeUsd = (notional * BINANCE_TAKER_FEE_RATE).toFixed(4);
      const clientOrderId = makeHedgeOrderId(role, 1);
      const rec: WickHedgeRecord = {
        clientOrderId,
        positionId,
        mode: 'shadow',
        role,
        attempt: 1,
        symbol,
        side,
        orderType: 'LIMIT_IOC',
        limitPrice: simAvg,
        qty: remaining,
        filledQty: remaining,
        avgPrice: simAvg,
        feeUsd,
        status: 'filled',
        remoteId: `shadow-${clientOrderId}`,
        sentAt,
        ackAt: sentAt,
        fillTriggerAt,
        error: null,
      };
      this.store.tx(() => {
        this.store.insertHedge({ ...rec, status: 'inflight', filledQty: '0', avgPrice: null, accountedNotional: '0' });
        this.settleBinanceReport(rec.clientOrderId, {
          clientOrderId: rec.clientOrderId, symbol, side, quantity: remaining, filledQuantity: remaining,
          averagePrice: simAvg, status: 'filled', terminal: true, updatedAt: sentAt, remoteId: rec.remoteId!,
        });
      });
      try {
        this.store.insertTelemetry({
          at: sentAt,
          mode: 'shadow',
          kind: 'hedge',
          symbol,
          wsDelayMs: Math.max(0, wsReceivedAt - fillTriggerAt),
          prepMs: Math.max(0, sentAt - prepStart),
          roundTripMs: 15,
          expectedSlipBps: simSlipBps,
          actualSlipBps: simSlipBps,
          note: `影子模拟${role === 'hedge' ? '对冲' : '平仓'}`,
        });
      } catch { /* Telemetry is optional after a committed fill. */ }
      try {
        const rawBook = this.feed.getBook(symbol);
        this.onRecordEvent?.({
          at: sentAt,
          symbol,
          kind: 'shadow_hedge',
          side,
          refId: positionId,
          price: simAvg,
          qty: remaining,
          spreadBps: Number.isFinite(book.spreadBps) ? Number(book.spreadBps.toFixed(2)) : null,
          detail: {
            role,
            clientOrderId: rec.clientOrderId,
            binBid: book.bid,
            binAsk: book.ask,
            binBidQty: rawBook?.bidQty ?? null,
            binAskQty: rawBook?.askQty ?? null,
            simSlipBps,
            feeUsd,
            wsDelayMs: Math.max(0, wsReceivedAt - fillTriggerAt),
            prepMs: Math.max(0, sentAt - prepStart),
          },
        });
      } catch { /* recording must never affect hedging */ }
      return { ok: true, filledQty: remaining, avgPrice: simAvg, remainingQty: sub(targetQty, remaining), attentionReason: null };
    }

    // Live mode: L084 risk-reducing 3-attempt graded IOC -> MARKET fallback
    let totalFilled = '0';
    let totalAvg: string | null = null;
    let lastError: string | null = null;

    for (let attempt = 1; attempt <= 3; attempt++) {
      if (isZero(remaining) || cmp(remaining, rules.minQty) < 0) break;

      let book: { bid: string; ask: string; spreadBps: number };
      try {
        // Attempt 1 uses low-latency WS cache; retries (especially attempt 3 market fallback spread gate) force live REST quote (P2-5)
        book = await this.readFreshBinanceQuote(symbol, config, signal, attempt > 1);
      } catch (error) {
        lastError = `读取 Binance 盘口失败：${sanitizeErrorText(error)}`;
        continue;
      }

      const refPrice = side === 'buy' ? book.ask : book.bid;
      const useMarket = attempt === 3;
      const capQty = useMarket ? rules.maxMarketQty : rules.maxQty;
      const sendQty = floorToStep(min(remaining, capQty), rules.qtyStep);
      if (isZero(sendQty) || cmp(sendQty, rules.minQty) < 0) break;

      const estNotional = mul(sendQty, refPrice);
      if (!reduceOnly && cmp(estNotional, rules.minNotional) < 0) {
        break;
      }

      if (useMarket) {
        if (!config.hedgeMarketFallback) {
          lastError = '两轮 IOC 对冲未全部成交，且已关闭市价兜底';
          break;
        }
        if (book.spreadBps >= config.hedgeMaxSpreadBps) {
          lastError = `Binance 盘口点差过大（${book.spreadBps.toFixed(1)} bps >= ${config.hedgeMaxSpreadBps} bps），拒绝市价兜底`;
          break;
        }
      }

      const slipBps = attempt === 1 ? config.hedgeSlip1Bps : config.hedgeSlip2Bps;
      const limitPrice = useMarket
        ? null
        : priceAtOffsetBps(refPrice, side === 'buy' ? slipBps : -slipBps, rules.tickSize, side === 'buy' ? 'ceil' : 'floor');
      const clientOrderId = makeHedgeOrderId(role, attempt);

      const orderReq: OrderRequest = {
        clientOrderId,
        symbol,
        side,
        positionSide,
        reduceOnly,
        type: useMarket ? 'market' : 'limit',
        timeInForce: 'ioc',
        quantity: sendQty,
        limitPrice,
      };

      const sentAt = this.now();
      const hedgeRec: WickHedgeRecord = {
        clientOrderId,
        positionId,
        mode: 'live',
        role,
        attempt,
        symbol,
        side,
        orderType: useMarket ? 'MARKET' : 'LIMIT_IOC',
        limitPrice,
        qty: sendQty,
        filledQty: '0',
        avgPrice: null,
        feeUsd: null,
        status: 'inflight',
        accountedNotional: '0',
        remoteId: null,
        sentAt,
        ackAt: null,
        fillTriggerAt,
        error: null,
      };

      let persisted = false;
      let report: OrderReport | null = null;
      let receipt = hedgeRec;
      try {
        // L095 / L212: persist `inflight` synchronously inside beforeSend BEFORE HTTP call leaves the process
        report = await this.binance.place(this.binanceBinding, orderReq, {
          signal,
          beforeSend: () => {
            this.store.tx(() => {
              this.store.insertHedge(hedgeRec);
            });
            persisted = true;
          },
        });
      } catch (error) {
        const errAt = this.now();
        const msg = sanitizeErrorText(error);
        lastError = msg;

        if (!persisted) {
          return {
            ok: false,
            filledQty: totalFilled,
            avgPrice: totalAvg,
            remainingQty: sub(targetQty, totalFilled),
            attentionReason: `发单前中止（未发送到交易所）：${msg}`,
          };
        }

        const current = this.store.getHedge(clientOrderId)!;
        if (current.status !== 'inflight') {
          receipt = current; // Recovery may have already recorded this receipt.
        } else if (error instanceof VenueError && (error.kind === 'rejected' || error.kind === 'not-sent')) {
          this.store.updateHedge({ ...current, status: 'rejected', ackAt: errAt, error: msg });
          continue;
        } else {
          receipt = { ...current, status: 'unknown', ackAt: errAt, error: msg };
          this.store.updateHedge(receipt);
        }
      }

      if (report) {
        try {
          receipt = this.settleBinanceReport(clientOrderId, report);
        } catch (error) {
          // Preserve positive observation if storage is writable again; never downgrade a committed receipt.
          const current = this.store.getHedge(clientOrderId);
          if (current && report.clientOrderId === clientOrderId && (current.status === 'inflight' || current.status === 'unknown')) {
            this.store.updateHedge({ ...current, status: 'unknown', remoteId: current.remoteId ?? report.remoteId, error: sanitizeErrorText(error) });
          }
          // The order intent is still durable. A local write failure is never a venue rejection.
          return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining,
            attentionReason: `Binance 原单 ${clientOrderId} 成交结算未确认：${sanitizeErrorText(error)}` };
        }
      }
      if (receipt.status === 'unknown') {
        const recov = await this.reconcileUnknownHedge(receipt, orderReq, positionId, signal, false);
        if (!recov.settled) return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: recov.reason };
        receipt = this.store.getHedge(clientOrderId)!;
      }
      if (!isZero(receipt.filledQty) && receipt.avgPrice) {
        totalAvg = weightedAvgPrice(totalFilled, totalAvg, receipt.filledQty, receipt.avgPrice);
        totalFilled = add(totalFilled, receipt.filledQty);
        remaining = floorToStep(sub(remaining, receipt.filledQty), rules.qtyStep);
        const ackAt = receipt.ackAt ?? this.now();
        try {
          const actualSlipBps = side === 'buy' ? diffBps(receipt.avgPrice, refPrice) : diffBps(refPrice, receipt.avgPrice);
          this.store.insertTelemetry({
            at: ackAt, mode, kind: 'hedge', symbol, wsDelayMs: Math.max(0, wsReceivedAt - fillTriggerAt),
            prepMs: Math.max(0, sentAt - prepStart), roundTripMs: Math.max(0, ackAt - sentAt),
            expectedSlipBps: useMarket ? config.hedgeMaxSpreadBps : slipBps,
            actualSlipBps: Number(actualSlipBps.toFixed(2)), note: `第 ${attempt} 轮 ${receipt.orderType}`,
          });
        } catch { /* A telemetry failure cannot change an already committed receipt. */ }
      }
    }

    const finalRemaining = sub(targetQty, totalFilled);
    const remUsd = Number(finalRemaining) * Number(asterAvgPrice);
    const ok = (cmp(finalRemaining, rules.minQty) < 0 || remUsd < 25) && !(role === 'hedge' && isZero(totalFilled));
    return {
      ok,
      filledQty: totalFilled,
      avgPrice: totalAvg,
      remainingQty: cmp(finalRemaining, '0') > 0 ? finalRemaining : '0',
      attentionReason: ok ? null : (lastError ?? `对冲 3 轮后仍剩余 ${finalRemaining} 未成交（约 $${remUsd.toFixed(1)}）`),
    };
  }

  /**
   * Bounded query backoff + post-query openOrders & positionRisk cross-check (L039/L091/L092/L093/P0-3).
   * Never declares "not found = rejected" before requestValidityMs (10s) has elapsed, never if order was ever observed
   * working, and resets consecutive not-found count on any transient query error.
   */
  private async reconcileUnknownHedge(
    hedge: WickHedgeRecord,
    orderReq: OrderRequest,
    positionId: string,
    signal: AbortSignal,
    coldStart: boolean,
  ): Promise<{ settled: boolean; filledQty: string; avgPrice: string | null; reason: string | null }> {
    const startAt = this.now();
    const validityMs = this.binance.capabilities.requestValidityMs ?? 10_000;
    let consecutiveNotFound = 0;
    let sawWorkingOrder = hedge.remoteId !== null || !isZero(hedge.filledQty);
    if (hedge.accountedNotional === null) return { settled: false, filledQty: '0', avgPrice: null, reason: '升级前 Binance 原单缺少逐单记账依据，须人工核对' };

    for (let i = 0; i < UNKNOWN_BACKOFF_MS.length; i++) {
      if (signal.aborted) return { settled: false, filledQty: '0', avgPrice: null, reason: '核验被中断' };
      if (!coldStart || i > 0) {
        await this.sleep(UNKNOWN_BACKOFF_MS[i]!, signal);
      }
      if (this.now() - startAt > UNKNOWN_MAX_ELAPSED_MS) break;

      try {
        const report = await this.binance.query(this.binanceBinding, orderReq, { signal, remoteId: hedge.remoteId });
        if (report === null) {
          // Only accumulate consecutive not-found reads once the signed request's validity window has expired
          if (!sawWorkingOrder && this.now() - hedge.sentAt >= validityMs) {
            consecutiveNotFound++;
          } else {
            consecutiveNotFound = 0;
          }

          if (!sawWorkingOrder && consecutiveNotFound >= 2) {
            // Fresh post-query account read checking BOTH openOrders and positionRisk (L091/P0-3)
            const snap = await this.binance.account(this.binanceBinding, [hedge.symbol], { signal }).catch(() => null);
            if (!snap) {
              consecutiveNotFound = 0;
              continue;
            }
            const stillOpen = snap.openOrders.find(o => o.clientOrderId === hedge.clientOrderId && o.symbol === hedge.symbol);
            if (stillOpen) {
              const latest = this.store.getHedge(hedge.clientOrderId)!;
              if ((latest.status === 'inflight' || latest.status === 'unknown') && latest.remoteId === null) {
                hedge = { ...latest, remoteId: stillOpen.remoteId, status: 'unknown' };
                this.store.updateHedge(hedge);
              }
              sawWorkingOrder = true;
              consecutiveNotFound = 0;
              continue;
            }
            const curPos = this.store.getPosition(positionId);
            if (!curPos) {
              return { settled: false, filledQty: '0', avgPrice: null, reason: '关联仓位缺失' };
            }
            // Round-2 P1-5: Aggregate ALL active live positions on this symbol (and fail-closed if sibling unsettled hedges/attention exist)
            const otherUnsettled = this.store.listUnsettledHedges().some(
              h => h.symbol === hedge.symbol && h.clientOrderId !== hedge.clientOrderId,
            );
            const symbolLive = this.store.listActivePositions('live').filter(p => p.symbol === hedge.symbol);
            const hasRiskySibling = symbolLive.some(p => p.id !== positionId && (p.status === 'attention' || p.status === 'hedging'));
            if (otherUnsettled || hasRiskySibling) {
              return {
                settled: false,
                filledQty: '0',
                avgPrice: null,
                reason: `同标的 ${hedge.symbol} 存在其他未结清对冲或异常仓位，无法安全按余额反推 ${hedge.clientOrderId} 未成交，须人工核对`,
              };
            }
            const binSide = curPos.direction === 'long_aster' ? 'short' : 'long';
            const isHedgeMode = snap.positionModes[hedge.symbol] === 'hedge';
            let matched = false;
            let liveDesc = '0';
            let expectedDesc = '0';
            if (isHedgeMode) {
              const livePos = snap.positions.find(p => p.symbol === hedge.symbol && p.side === binSide);
              const liveQty = livePos ? livePos.quantity : '0';
              let expectedSide = '0';
              for (const p of symbolLive) {
                const pBinSide = p.direction === 'long_aster' ? 'short' : 'long';
                if (pBinSide === binSide) expectedSide = add(expectedSide, sub(p.binanceQty, p.binanceClosedQty));
              }
              matched = cmp(liveQty, expectedSide) === 0;
              liveDesc = liveQty;
              expectedDesc = expectedSide;
            } else {
              // One-way mode: compare net signed Binance quantity (long positive, short negative) across all active positions
              let liveNet = '0';
              for (const lp of snap.positions) {
                if (lp.symbol !== hedge.symbol) continue;
                liveNet = lp.side === 'long' ? add(liveNet, lp.quantity) : sub(liveNet, lp.quantity);
              }
              let expectedNet = '0';
              for (const p of symbolLive) {
                const rem = sub(p.binanceQty, p.binanceClosedQty);
                expectedNet = p.direction === 'short_aster' ? add(expectedNet, rem) : sub(expectedNet, rem);
              }
              matched = cmp(liveNet, expectedNet) === 0;
              liveDesc = liveNet;
              expectedDesc = expectedNet;
            }
            const latest = this.store.getHedge(hedge.clientOrderId)!;
            if (latest.status !== 'unknown' && latest.status !== 'inflight') {
              return { settled: true, filledQty: latest.filledQty, avgPrice: latest.avgPrice, reason: null };
            }
            if (matched && latest.remoteId === null && isZero(latest.filledQty) && latest.accountedNotional === '0') {
              this.store.updateHedge({ ...latest, status: 'rejected', ackAt: this.now(), error: '超过有效期且连续查无并经最新持仓/挂单核验未成交' });
              return { settled: true, filledQty: '0', avgPrice: null, reason: null };
            }
            return {
              settled: false,
              filledQty: '0',
              avgPrice: null,
              reason: `查无委托 ${hedge.clientOrderId} 但最新 Binance 持仓(${liveDesc})与账本(${expectedDesc})不一致，须人工核对`,
            };
          }
          continue;
        }

        // Order exists on venue -> reset not-found counter and forbid empty-read rejection forever (L093)
        consecutiveNotFound = 0;
        sawWorkingOrder = true;

        try {
          hedge = this.settleBinanceReport(hedge.clientOrderId, report);
        } catch (error) {
          // A confirmed query followed by a database failure must survive a later restart + empty query.
          const cur = this.store.getHedge(hedge.clientOrderId);
          if (cur && (cur.status === 'inflight' || cur.status === 'unknown') && report.clientOrderId === cur.clientOrderId) {
            this.store.updateHedge({ ...cur, status: 'unknown', remoteId: cur.remoteId ?? report.remoteId, error: sanitizeErrorText(error) });
          }
          return { settled: false, filledQty: hedge.filledQty, avgPrice: hedge.avgPrice, reason: `Binance 原单回执待核对：${sanitizeErrorText(error)}` };
        }
        if (hedge.status !== 'inflight' && hedge.status !== 'unknown') {
          return { settled: true, filledQty: hedge.filledQty, avgPrice: hedge.avgPrice, reason: null };
        }
      } catch {
        // Any transient query failure resets consecutive not-found streak (L093)
        consecutiveNotFound = 0;
      }
    }

    return {
      settled: false,
      filledQty: '0',
      avgPrice: null,
      reason: `Binance 委托 ${hedge.clientOrderId} 超过 30 秒仍未确认终态`,
    };
  }

  private reconstructOrderRequest(hedge: WickHedgeRecord, pos: WickPositionRecord): OrderRequest {
    const positionSide: 'long' | 'short' = pos.direction === 'long_aster' ? 'short' : 'long';
    return {
      clientOrderId: hedge.clientOrderId,
      symbol: hedge.symbol,
      side: hedge.side,
      positionSide,
      reduceOnly: hedge.role === 'unwind',
      type: hedge.orderType === 'MARKET' ? 'market' : 'limit',
      timeInForce: 'ioc',
      quantity: hedge.qty,
      limitPrice: hedge.limitPrice,
    };
  }

  private escalateAttention(positionId: string, reason: string): WickPositionRecord | null {
    const at = this.now();
    const safeReason = sanitizeErrorText(reason);
    const updated = this.store.tx(() => {
      const cur = this.store.getPosition(positionId);
      if (!cur) return null;
      const next: WickPositionRecord = {
        ...cur,
        status: 'attention',
        attentionReason: safeReason,
        updatedAt: at,
      };
      this.store.upsertPosition(next);
      return next;
    });
    this.onHaltRequired(safeReason, positionId);
    this.onAlert('fault', `【Aster 接针异常转人工】仓位 ${updated?.symbol ?? positionId}：${safeReason}；已冻结开新单并切换 halted，请立即在两所核对持仓`);
    return updated;
  }
}
