// Millisecond Binance hedge & unwind leg executor for cex-wick (R3 core).
// Supports Gate + Bitget parallel catching into one shared Binance account:
// - Per-Binance-symbol single-flight queue serializes Gate/Bitget fills targeting the same Binance contract
// - Shadow mode waits shadowHedgeDelayMs (default 75ms), fetches newer Binance quote, settles with shadowHedgeSlipBps
//   and records triggerBinMid, postDelayBinMid, and adverseSelectionBps
// - Live mode runs L084 risk-reducing 3-attempt graded IOC -> MARKET fallback + strict L039/L091/L092/L093 recovery.
import { randomUUID } from 'node:crypto';
import { anySignal } from '../any-signal.mjs';
import { VenueError, type OrderReport, type OrderRequest, type VenueConnector } from '../connector.ts';
import { ContractError, type AccountBinding } from '../contracts.ts';
import { add, cmp, decimal, floorToStep, isZero, min, mul, sub } from '../decimal.ts';
import type { BinanceBookFeed } from './binance-feed.ts';
import { pnlForPosition } from './pnl.ts';
import { mergeOrderMonotonic, type QuoterFillEvent } from './quoter.ts';
import type { WickStore } from './store.ts';
import {
  accrueFill,
  BINANCE_TAKER_FEE_RATE,
  diffBps,
  makeHedgeClientOrderId,
  priceAtOffsetBps,
  sanitizeErrorText,
  weightedAvgPrice,
  type CatchVenueId,
  type SymbolContractRules,
  type WickConfig,
  type WickHedgeRecord,
  type WickHedgeRole,
  type WickPositionRecord,
  type WickRecordingEventInput,
} from './types.ts';

const UNKNOWN_BACKOFF_MS = [1_500, 2_500, 3_500, 4_000, 4_500, 5_000, 5_000];
const UNKNOWN_MAX_ELAPSED_MS = 30_000;
/** 「累计成交量不够 Binance 最小下单量」这一种转人工原因的标记；只有它允许同一接针单后续成交时自动补对冲。 */
const BELOW_MIN_HEDGE_REASON = '低于 Binance 最小下单门槛';

/** Binance USDT-M position mode is account-wide. A balance alone and a cached identity cannot prove it. */
export async function verifySharedBinanceMode(
  binance: VenueConnector, binding: AccountBinding, signal: AbortSignal,
): Promise<void> {
  const snapshot = await binance.account(binding, ['BTCUSDT'], { signal });
  if (snapshot.venue !== 'binance' || snapshot.accountId !== binding.accountId) {
    throw new ContractError(409, 'binance_account_mismatch', 'Binance 签名读取的账户与接针账本绑定不一致');
  }
  if (snapshot.positionModes?.BTCUSDT !== 'hedge') {
    throw new ContractError(409, 'position_mode_mismatch',
      'Gate 和 Bitget 共用 Binance 实盘对冲须为双向持仓（Hedge Mode）。单向账户请先结清另一所的持仓和委托，只启用一所');
  }
}

export interface HedgerDeps {
  assertCredentialsIntact?: () => void;
  binance: VenueConnector;
  binanceBinding: AccountBinding | null;
  feed: BinanceBookFeed;
  store: WickStore;
  getRules: (venue: CatchVenueId, symbol: string) => SymbolContractRules | undefined;
  sharedBinance?: () => boolean;
  onPositionRepriced?: (pos: WickPositionRecord) => void;
  onFillOpened?: (venue: CatchVenueId, symbol: string, side: 'buy' | 'sell') => void;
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
  if (signal.aborted || ms <= 0) return Promise.resolve();
  return new Promise(resolve => {
    const sig = anySignal([signal], ms);
    sig.addEventListener('abort', () => resolve(), { once: true });
  });
}

function computeAdverseSelectionBps(hedgeSide: 'buy' | 'sell', triggerMid: string, postDelayMid: string): number {
  const raw = hedgeSide === 'sell'
    ? diffBps(triggerMid, postDelayMid)
    : diffBps(postDelayMid, triggerMid);
  return Number.isFinite(raw) ? Number(raw.toFixed(2)) : 0;
}

export class WickHedger {
  private readonly binance: VenueConnector;
  private readonly binanceBinding: AccountBinding | null;
  private readonly feed: BinanceBookFeed;
  private readonly store: WickStore;
  private readonly getRules: (venue: CatchVenueId, symbol: string) => SymbolContractRules | undefined;
  private readonly sharedBinance?: () => boolean;
  private readonly assertCredentialsIntact?: () => void;
  private readonly onPositionRepriced?: (pos: WickPositionRecord) => void;
  private readonly onFillOpened?: (venue: CatchVenueId, symbol: string, side: 'buy' | 'sell') => void;
  private readonly onRecordEvent?: (ev: WickRecordingEventInput) => void;
  private readonly onHaltRequired: (reason: string, positionId: string) => void;
  private readonly onAlert: (category: 'fault' | 'progress', text: string) => void;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;

  /** Per-Binance-symbol single-flight queue to serialize partial fills, Gate/Bitget hedges & unwind legs. */
  private readonly queues = new Map<string, Promise<void>>();
  private inFlightCount = 0;
  private verifiedAccount: Promise<void> | null = null;

  constructor(deps: HedgerDeps) {
    this.binance = deps.binance;
    this.binanceBinding = deps.binanceBinding;
    this.feed = deps.feed;
    this.store = deps.store;
    this.getRules = deps.getRules;
    this.sharedBinance = deps.sharedBinance;
    this.assertCredentialsIntact = deps.assertCredentialsIntact;
    this.onPositionRepriced = deps.onPositionRepriced;
    this.onFillOpened = deps.onFillOpened;
    this.onRecordEvent = deps.onRecordEvent;
    this.onHaltRequired = deps.onHaltRequired;
    this.onAlert = deps.onAlert;
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? defaultSleep;
  }

  activeInFlightCount(): number {
    return this.inFlightCount;
  }

  verifyBinanceAccount(symbol: string, signal: AbortSignal): Promise<void> {
    const binding = this.binanceBinding;
    if (!binding) {
      return Promise.reject(new ContractError(409, 'live_credentials_required', '当前为免 API 观察模式，请先配置实盘账户后再执行 Binance 实盘操作'));
    }
    if (!this.verifiedAccount) {
      const snapshot = this.binance.accountBalance
        ? this.binance.accountBalance(binding, { signal })
        : this.binance.account(binding, [symbol], { signal });
      this.verifiedAccount = snapshot.then(row => {
        if (row.venue !== 'binance' || row.accountId !== binding.accountId) {
          throw new Error('Binance 签名读取的账户与接针账本绑定不一致');
        }
      }).catch(error => { this.verifiedAccount = null; throw error; });
    }
    return this.verifiedAccount;
  }

  /** Enqueue one catch fill event (Gate or Bitget) onto the Binance symbol's single-flight hedge queue. */
  handleCatchFill(fill: QuoterFillEvent, config: WickConfig, signal: AbortSignal): Promise<WickPositionRecord | null> {
    return this.enqueueSymbol(fill.symbol, () => this.processCatchFill(fill, config, signal));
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
      } else if (pos.status === 'closed') {
        attentionCount++;
        this.onHaltRequired(outcome.reason ?? `冷启动发现已归档仓位 ${pos.id} 遗留未结对冲单 ${hedge.clientOrderId}`, pos.id);
      } else {
        attentionCount++;
        this.escalateAttention(pos.id, outcome.reason ?? `冷启动核验对冲单 ${hedge.clientOrderId} 无法确认结果`);
      }
    }

    for (const pos of this.store.listActivePositions('live')) {
      if (pos.status === 'attention') {
        attentionCount++;
      } else if (pos.status === 'hedging') {
        const gap = sub(pos.catchQty, pos.binanceQty);
        const gapUsd = Math.max(0, Number(gap)) * Number(pos.catchAvgPrice);
        if (gapUsd >= 5 || isZero(pos.binanceQty)) {
          attentionCount++;
          this.escalateAttention(pos.id, `冷启动发现未对冲裸露仓位 ${pos.venue.toUpperCase()}:${pos.symbol} 净差 ${gap}（约 $${gapUsd.toFixed(1)}）`);
        } else {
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

  private async processCatchFill(fill: QuoterFillEvent, config: WickConfig, signal: AbortSignal): Promise<WickPositionRecord | null> {
    const direction = fill.side === 'buy' ? 'long_catch' : 'short_catch';
    const venue = fill.venue;
    const venueCfg = config.venues[venue];
    const at = this.now();

    const prior = this.store.getOrder(fill.clientOrderId);
    if (prior && (prior.venue !== venue || prior.symbol !== fill.symbol || prior.side !== fill.side || prior.mode !== fill.mode || prior.role !== 'catch' ||
        (fill.quantity !== undefined && cmp(prior.qty, fill.quantity) !== 0) ||
        (prior.exchangeOrderId !== null && fill.exchangeOrderId !== null && prior.exchangeOrderId !== fill.exchangeOrderId))) {
      throw new Error('接针成交与持久化原单身份不一致');
    }
    const reportAt = fill.reportAt ?? fill.tradeTime;
    const observed = mergeOrderMonotonic(prior, {
      clientOrderId: fill.clientOrderId,
      exchangeOrderId: fill.exchangeOrderId,
      venue,
      mode: fill.mode,
      symbol: fill.symbol,
      role: 'catch',
      tier: prior?.tier ?? 1,
      side: fill.side,
      price: prior?.price ?? fill.avgPrice ?? '0',
      qty: prior?.qty ?? fill.quantity ?? fill.filledQty,
      filledQty: fill.filledQty,
      avgPrice: fill.avgPrice,
      feeUsd: fill.feeUsd ?? prior?.feeUsd ?? null,
      reportAt,
      statusAt: fill.statusAt === undefined ? reportAt : fill.statusAt,
      orderType: 'GTX',
      anchorPrice: prior?.anchorPrice ?? fill.avgPrice ?? '0',
      targetBps: prior?.targetBps ?? 0,
      status: fill.status,
      positionId: prior?.positionId ?? null,
      createdAt: prior?.createdAt ?? at,
      updatedAt: at,
      closedAt: ['filled', 'canceled', 'expired', 'rejected'].includes(fill.status) ? at : null,
    });
    this.store.upsertOrder(observed);
    if (fill.mode === 'live') await this.verifyBinanceAccount(fill.symbol, signal);

    const priorFee = prior?.feeUsd ?? null;
    const feeChanged = priorFee !== (observed.feeUsd ?? null);
    const claimed = this.store.tx(() => {
      const delta = this.store.claimOrderFill(observed, observed.filledQty, observed.avgPrice, observed.reportAt ?? reportAt);
      if (!delta) {
        if (feeChanged && observed.positionId) {
          const closedPos = this.store.getPosition(observed.positionId);
          if (closedPos && closedPos.status === 'closed' && closedPos.netPnlUsd !== null) {
            const repriced: WickPositionRecord = { ...closedPos, ...pnlForPosition(this.store, closedPos), updatedAt: at };
            this.store.upsertPosition(repriced);
            return { target: repriced, deltaQty: '0', rehedged: false };
          }
        }
        return null;
      }
      const existing = observed.positionId
        ? this.store.getPosition(observed.positionId)
        : this.store.listActivePositions(fill.mode, venue).find(
            p => p.symbol === fill.symbol && p.direction === direction && (p.status === 'hedging' || p.status === 'hedged'),
          );
      if (observed.positionId && !existing) throw new Error('接针单关联仓位缺失');
      const amount = accrueFill(existing?.catchQty ?? '0', existing?.catchAvgPrice ?? null, existing?.catchNotional, delta.qty, delta.notional);
      let target: WickPositionRecord;
      if (existing) {
        const repriced = isZero(delta.qty);
        // 只因「累计成交量低于 Binance 最小下单门槛（最小数量或最小名义额）」转人工、Binance 一侧从未发过单也没有任何平仓记账的仓位：
        // 同一接针单在撤单落地前继续成交时，按累计未对冲量重新对冲，不能让后续成交裸露。
        // 其他来源的转人工（规则核验失败、发单前中止、冷启动裸露等，数量可能很大且人工可能已处置）
        // 和发过对冲单的仓位（含结果未知）仍只转人工，不重发。人工若已平掉此前的零头，多对冲的量小于 Binance 最小下单门槛。
        const rehedge = !repriced && existing.status === 'attention'
          && existing.attentionReason?.includes(BELOW_MIN_HEDGE_REASON) === true
          && isZero(existing.binanceQty) && isZero(existing.binanceClosedQty) && isZero(existing.catchClosedQty)
          && this.store.listHedgesForPosition(existing.id).length === 0;
        const managed = existing.status === 'hedging' || existing.status === 'hedged' || rehedge;
        target = {
          ...existing,
          status: repriced ? existing.status : managed ? 'hedging' : 'attention',
          attentionReason: rehedge ? null : repriced || managed ? existing.attentionReason : '原接针单在仓位平仓或待核对后收到成交变更，请核对双腿',
          netPnlUsd: repriced ? existing.netPnlUsd : null,
          catchQty: amount.qty,
          catchNotional: amount.notional,
          catchAvgPrice: amount.avg,
          residualQty: sub(amount.qty, existing.binanceQty),
          entrySpreadBps: existing.binanceAvgPrice === null ? null : Number((direction === 'long_catch'
            ? diffBps(existing.binanceAvgPrice, amount.avg) : diffBps(amount.avg, existing.binanceAvgPrice)).toFixed(2)),
          updatedAt: at,
        };
        if (repriced && existing.status === 'closed' && existing.netPnlUsd !== null) {
          Object.assign(target, pnlForPosition(this.store, target));
        }
      } else {
        target = {
          id: randomUUID(),
          venue,
          mode: fill.mode,
          symbol: fill.symbol,
          direction,
          status: 'hedging',
          catchQty: amount.qty,
          catchNotional: amount.notional,
          catchAvgPrice: amount.avg,
          catchClosedQty: '0',
          catchCloseAvgPrice: null,
          binanceQty: '0',
          binanceAvgPrice: null,
          binanceClosedQty: '0',
          binanceCloseAvgPrice: null,
          residualQty: amount.qty,
          catchMakerFeeRate: String(venueCfg.makerFeeRate),
          catchTakerFeeRate: String(venueCfg.takerFeeRate),
          binanceTakerFeeRate: String(BINANCE_TAKER_FEE_RATE),
          triggerBinMid: null,
          postDelayBinMid: null,
          adverseSelectionBps: null,
          shadowHedgeDelayMs: null,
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
        this.store.bindOrderPosition(fill.clientOrderId, target.id, at);
      }
      return { target, deltaQty: delta.qty, rehedged: existing?.status === 'attention' && target.status === 'hedging' };
    });

    if (!claimed) return null;
    const { target } = claimed;
    if (isZero(claimed.deltaQty)) {
      if (target.status === 'closed' && target.netPnlUsd !== null) this.onPositionRepriced?.(target);
      return target;
    }
    if (target.status === 'attention') return this.escalateAttention(target.id, target.attentionReason!);
    if (this.store.listUnsettledHedges().some(h => h.positionId === target.id)) {
      return this.escalateAttention(target.id, '原 Binance 对冲单仍未结清，请核对原单');
    }

    try { this.onFillOpened?.(venue, fill.symbol, fill.side); } catch { /* ignore */ }

    const needToHedge = sub(target.catchQty, target.binanceQty);
    if (cmp(needToHedge, '0') <= 0) {
      const done: WickPositionRecord = { ...target, status: 'hedged', hedgedAt: target.hedgedAt ?? at, updatedAt: at };
      this.store.upsertPosition(done);
      return done;
    }

    const binanceSide: 'buy' | 'sell' = direction === 'long_catch' ? 'sell' : 'buy';
    const binancePositionSide: 'long' | 'short' = direction === 'long_catch' ? 'short' : 'long';

    const outcome = await this.executeBinanceLeg({
      positionId: target.id,
      venue,
      symbol: target.symbol,
      mode: target.mode,
      direction: target.direction,
      catchAvgPrice: target.catchAvgPrice,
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

    const updated = this.store.tx(() => {
      const cur = this.store.getPosition(latest.id) ?? latest;
      const residual = sub(cur.catchQty, cur.binanceQty);
      const positiveResidual = cmp(residual, '0') > 0 ? residual : '0';
      const entrySpreadBps = cur.binanceAvgPrice
        ? Number((direction === 'long_catch'
          ? diffBps(cur.binanceAvgPrice, cur.catchAvgPrice)
          : diffBps(cur.catchAvgPrice, cur.binanceAvgPrice)).toFixed(2))
        : cur.entrySpreadBps;

      if (isZero(cur.binanceQty)) {
        const attn: WickPositionRecord = {
          ...cur,
          residualQty: positiveResidual,
          status: 'attention',
          attentionReason: `成交量 ${cur.catchQty} ${BELOW_MIN_HEDGE_REASON}，无法自动对冲，请人工平清 ${venue.toUpperCase()} 零碎仓位`,
          updatedAt: nowAt,
        };
        this.store.upsertPosition(attn);
        return attn;
      }

      const residualUsd = Number(positiveResidual) * Number(cur.catchAvgPrice);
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
      this.onAlert('fault', `【CEX 接针异常转人工】${updated.venue.toUpperCase()} ${updated.symbol}：${sanitizeErrorText(updated.attentionReason)}`);
    } else if (updated.status === 'hedged') {
      if (claimed.rehedged) {
        // 此前的转人工告警要求人工平清零碎仓位；现在已配平，必须明确撤回那条指令。
        this.onAlert('fault', `【CEX 接针已自动补对冲】${updated.venue.toUpperCase()} ${updated.symbol}：此前因成交量低于 Binance 最小下单门槛转人工的仓位，同一接针单后续成交后已按累计量 ${updated.binanceQty} 对冲；请勿再手工平掉该零碎仓位。引擎仍处于停机状态，核对无误后再恢复`);
      }
      const advStr = updated.adverseSelectionBps !== null && updated.adverseSelectionBps !== undefined
        ? `，逆选滑点 ${updated.adverseSelectionBps} bps`
        : '';
      this.onAlert(
        'progress',
        `【CEX 接针已对冲】${updated.mode === 'shadow' ? '[影子] ' : ''}${updated.venue.toUpperCase()} ${updated.symbol} ${updated.direction === 'long_catch' ? '接多/空BN' : '接空/多BN'} 数量 ${updated.binanceQty}，入场毛价差 ${updated.entrySpreadBps ?? '-'} bps${advStr}`,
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
    const gap = sub(min(pos.catchClosedQty, pos.binanceQty), pos.binanceClosedQty);
    if (cmp(gap, '0') <= 0) return { ok: true, filledQty: '0', avgPrice: null, remainingQty: '0', attentionReason: null };
    if (pos.status === 'attention' || pos.status === 'closed' || this.store.listUnsettledHedges().some(h => h.positionId === positionId)) {
      return { ok: false, filledQty: '0', avgPrice: null, remainingQty: qty, attentionReason: '原单或仓位仍待核对' };
    }
    qty = min(qty, gap);
    const side: 'buy' | 'sell' = pos.direction === 'long_catch' ? 'buy' : 'sell';
    const positionSide: 'long' | 'short' = pos.direction === 'long_catch' ? 'short' : 'long';

    const outcome = await this.executeBinanceLeg({
      positionId: pos.id,
      venue: pos.venue,
      symbol: pos.symbol,
      mode: pos.mode,
      direction: pos.direction,
      catchAvgPrice: pos.catchAvgPrice,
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

  private async resolveStepRules(
    venue: CatchVenueId,
    symbol: string,
    signal: AbortSignal,
  ): Promise<{ tickSize: string; qtyStep: string; minQty: string; maxQty: string; maxMarketQty: string; minNotional: string }> {
    const cached = this.getRules(venue, symbol);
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
  ): Promise<{ bid: string; ask: string; spreadBps: number; mid: string; bidQty?: string | null; askQty?: string | null }> {
    if (!forceRest) {
      const ws = this.feed.getFreshBook(symbol, Math.max(3_000, config.bookFreshnessMs), config.symbolBookFreshnessMs);
      if (ws) return { bid: ws.bid, ask: ws.ask, spreadBps: ws.spreadBps, mid: ws.mid, bidQty: ws.bidQty, askQty: ws.askQty };
    }
    const q = await this.binance.quote(symbol, { signal });
    const sumBidAsk = Number(q.bid) + Number(q.ask);
    const mid = Number.isFinite(sumBidAsk) && sumBidAsk > 0 ? String(sumBidAsk / 2) : q.bid;
    return { bid: q.bid, ask: q.ask, spreadBps: diffBps(q.ask, q.bid), mid };
  }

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
        ...hedge,
        filledQty: qty,
        avgPrice: avg,
        accountedNotional: amount,
        ackAt: at,
        remoteId: report.remoteId,
        feeUsd: avg ? (Number(amount) * BINANCE_TAKER_FEE_RATE).toFixed(4) : null,
        error: null,
        status: !report.terminal ? 'unknown' : report.status === 'filled' ? 'filled' :
          !isZero(qty) ? 'partial' : report.status === 'rejected' ? 'rejected' : 'canceled',
      };
      this.store.updateHedge(next);
      if (!isZero(dq) || !isZero(dn)) {
        if (hedge.role === 'hedge') {
          const total = accrueFill(cur.binanceQty, cur.binanceAvgPrice, cur.binanceNotional, dq, dn);
          const residual = sub(cur.catchQty, total.qty);
          this.store.upsertPosition({
            ...cur,
            binanceQty: total.qty,
            binanceAvgPrice: total.avg,
            binanceNotional: total.notional,
            residualQty: residual,
            triggerBinMid: hedge.triggerBinMid ?? cur.triggerBinMid ?? null,
            postDelayBinMid: hedge.postDelayBinMid ?? cur.postDelayBinMid ?? null,
            adverseSelectionBps: hedge.adverseSelectionBps ?? cur.adverseSelectionBps ?? null,
            shadowHedgeDelayMs: hedge.hedgeDelayMs ?? cur.shadowHedgeDelayMs ?? null,
            entrySpreadBps: Number((cur.direction === 'long_catch' ? diffBps(total.avg, cur.catchAvgPrice) : diffBps(cur.catchAvgPrice, total.avg)).toFixed(2)),
            updatedAt: at,
          });
        } else {
          const total = accrueFill(cur.binanceClosedQty, cur.binanceCloseAvgPrice, cur.binanceCloseNotional, dq, dn);
          this.store.upsertPosition({
            ...cur,
            binanceClosedQty: total.qty,
            binanceCloseAvgPrice: total.avg,
            binanceCloseNotional: total.notional,
            updatedAt: at,
          });
        }
      }
      return next;
    });
  }

  private async executeBinanceLeg(params: {
    positionId: string;
    venue: CatchVenueId;
    symbol: string;
    mode: WickPositionRecord['mode'];
    direction: WickPositionRecord['direction'];
    catchAvgPrice: string;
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
    const { positionId, venue, symbol, mode, catchAvgPrice, role, side, positionSide, reduceOnly, targetQty, config, fillTriggerAt, wsReceivedAt, signal } = params;
    const prepStart = this.now();

    let rules: { tickSize: string; qtyStep: string; minQty: string; maxQty: string; maxMarketQty: string; minNotional: string };
    try {
      if (mode === 'live') await this.verifyBinanceAccount(symbol, signal);
      rules = await this.resolveStepRules(venue, symbol, signal);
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

    // Shadow mode (Day-1 fixed): simulate RTT with shadowHedgeDelayMs, capture triggerBinMid & postDelayBinMid,
    // settle against newer Binance WS tick (or REST/latest fallback) + shadowHedgeSlipBps, and log adverseSelectionBps.
    if (mode === 'shadow') {
      const triggerAt = this.now();
      const preBook = this.feed.getFreshBook(symbol, Math.max(3_000, config.bookFreshnessMs), config.symbolBookFreshnessMs)
        ?? this.feed.getBook(symbol);
      const triggerBinMid = preBook?.mid ?? catchAvgPrice;

      const delayMs = config.shadowHedgeDelayMs;
      if (delayMs > 0) {
        await this.sleep(delayMs, signal);
      }

      const freshAfterDelay = this.feed.getBookAfter(
        symbol,
        triggerAt,
        Math.max(3_000, config.bookFreshnessMs + delayMs),
      );
      const postBook = freshAfterDelay
        ? { bid: freshAfterDelay.bid, ask: freshAfterDelay.ask, spreadBps: freshAfterDelay.spreadBps, mid: freshAfterDelay.mid, bidQty: freshAfterDelay.bidQty, askQty: freshAfterDelay.askQty }
        : await this.readFreshBinanceQuote(symbol, config, signal, true).catch(() =>
          preBook
            ? { bid: preBook.bid, ask: preBook.ask, spreadBps: preBook.spreadBps, mid: preBook.mid, bidQty: preBook.bidQty, askQty: preBook.askQty }
            : { bid: catchAvgPrice, ask: catchAvgPrice, spreadBps: 2, mid: catchAvgPrice, bidQty: null, askQty: null },
        );

      const postDelayBinMid = postBook.mid;
      const adverseSelectionBps = computeAdverseSelectionBps(side, triggerBinMid, postDelayBinMid);
      const simSlipBps = config.shadowHedgeSlipBps;
      const baseRef = side === 'buy' ? postBook.ask : postBook.bid;
      const simAvg = priceAtOffsetBps(baseRef, side === 'buy' ? simSlipBps : -simSlipBps, rules.tickSize, side === 'buy' ? 'ceil' : 'floor');
      const sentAt = this.now();
      const notional = Number(mul(remaining, simAvg));
      const feeUsd = (notional * BINANCE_TAKER_FEE_RATE).toFixed(4);
      const clientOrderId = makeHedgeClientOrderId(role, 1, sentAt);
      const rec: WickHedgeRecord = {
        clientOrderId,
        positionId,
        venue,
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
        triggerBinMid,
        postDelayBinMid,
        adverseSelectionBps,
        hedgeDelayMs: delayMs,
        error: null,
      };
      this.store.tx(() => {
        this.store.insertHedge({ ...rec, status: 'inflight', filledQty: '0', avgPrice: null, accountedNotional: '0' });
        this.settleBinanceReport(rec.clientOrderId, {
          clientOrderId: rec.clientOrderId,
          symbol,
          side,
          quantity: remaining,
          filledQuantity: remaining,
          averagePrice: simAvg,
          status: 'filled',
          terminal: true,
          updatedAt: sentAt,
          remoteId: rec.remoteId!,
        });
      });
      try {
        this.store.insertTelemetry({
          at: sentAt,
          venue,
          mode: 'shadow',
          kind: 'hedge',
          symbol,
          wsDelayMs: Math.max(0, wsReceivedAt - fillTriggerAt),
          prepMs: Math.max(0, sentAt - prepStart),
          roundTripMs: delayMs,
          expectedSlipBps: simSlipBps,
          actualSlipBps: Number((simSlipBps + adverseSelectionBps).toFixed(2)),
          triggerBinMid,
          postDelayBinMid,
          adverseSelectionBps,
          note: `影子模拟${role === 'hedge' ? '对冲' : '平仓'}（RTT ${delayMs}ms）`,
        });
      } catch { /* telemetry optional */ }
      try {
        this.onRecordEvent?.({
          at: sentAt,
          venue,
          symbol,
          kind: 'shadow_hedge',
          side,
          refId: positionId,
          price: simAvg,
          qty: remaining,
          spreadBps: Number.isFinite(postBook.spreadBps) ? Number(postBook.spreadBps.toFixed(2)) : null,
          triggerBinMid,
          postDelayBinMid,
          adverseSelectionBps,
          hedgeDelayMs: delayMs,
          detail: {
            role,
            clientOrderId: rec.clientOrderId,
            binBid: postBook.bid,
            binAsk: postBook.ask,
            binBidQty: postBook.bidQty ?? null,
            binAskQty: postBook.askQty ?? null,
            simSlipBps,
            feeUsd,
            wsDelayMs: Math.max(0, wsReceivedAt - fillTriggerAt),
            prepMs: Math.max(0, sentAt - prepStart),
          },
        });
      } catch { /* recording never blocks hedging */ }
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
        // 零成交、此前没有报错、只因名义额不够退出：与「数量不够最小下单量」同属可续对冲的来源，原因里带同一个标记。
        // 续对冲另要求该仓位没有任何对冲记录，所以前几轮已发过单的不会被放行。
        if (role === 'hedge' && isZero(totalFilled) && lastError === null) {
          lastError = `成交量 ${targetQty}（约 $${Number(estNotional).toFixed(1)}）${BELOW_MIN_HEDGE_REASON}（最小名义额 ${rules.minNotional}），无法自动对冲，请人工平清 ${venue.toUpperCase()} 零碎仓位`;
        }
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
      const sentAt = this.now();
      const clientOrderId = makeHedgeClientOrderId(role, attempt, sentAt);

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

      const hedgeRec: WickHedgeRecord = {
        clientOrderId,
        positionId,
        venue,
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
      let retryBlocked = false;
      let report: OrderReport | null = null;
      let receipt = hedgeRec;
      const binding = this.binanceBinding;
      if (!binding) {
        return {
          ok: false,
          filledQty: totalFilled,
          avgPrice: totalAvg,
          remainingQty: sub(targetQty, totalFilled),
          attentionReason: '当前为免 API 观察模式，禁止执行 Binance 实盘下单',
        };
      }
      try {
        report = await this.binance.place(binding, orderReq, {
          signal,
          // Pin new dual-venue hedges to LONG/SHORT even if account mode changes after preflight.
          ...(!reduceOnly && this.sharedBinance?.() ? { positionMode: 'hedge' as const } : {}),
          beforeSend: () => {
            this.assertCredentialsIntact?.();
            if (!persisted) {
              hedgeRec.sentAt = this.now();
              this.store.tx(() => this.store.insertHedge(hedgeRec));
              persisted = true;
            } else {
              // Binance 明确拒绝时间戳后按原号校时重发。仅续记这次发送时间，以它判断查无窗口。
              retryBlocked = true;
              this.store.markLiveHedgeRetry(hedgeRec, this.now());
              retryBlocked = false;
            }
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

        const current = this.store.getHedge(clientOrderId);
        if (retryBlocked || !current) {
          return {
            ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining,
            attentionReason: `Binance 对冲原单 ${clientOrderId} 待核对，已停止重试：${msg}`,
          };
        }
        if (current.status !== 'inflight') {
          receipt = current;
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
          const current = this.store.getHedge(clientOrderId);
          if (current && report.clientOrderId === clientOrderId && (current.status === 'inflight' || current.status === 'unknown')) {
            this.store.updateHedge({ ...current, status: 'unknown', remoteId: current.remoteId ?? report.remoteId, error: sanitizeErrorText(error) });
          }
          return {
            ok: false,
            filledQty: totalFilled,
            avgPrice: totalAvg,
            remainingQty: remaining,
            attentionReason: `Binance 原单 ${clientOrderId} 成交结算未确认：${sanitizeErrorText(error)}`,
          };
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
            at: ackAt,
            venue,
            mode,
            kind: 'hedge',
            symbol,
            wsDelayMs: Math.max(0, wsReceivedAt - fillTriggerAt),
            prepMs: Math.max(0, sentAt - prepStart),
            roundTripMs: Math.max(0, ackAt - sentAt),
            expectedSlipBps: useMarket ? config.hedgeMaxSpreadBps : slipBps,
            actualSlipBps: Number(actualSlipBps.toFixed(2)),
            note: `第 ${attempt} 轮 ${receipt.orderType}`,
          });
        } catch { /* telemetry optional */ }
      }
    }

    const finalRemaining = sub(targetQty, totalFilled);
    const remUsd = Number(finalRemaining) * Number(catchAvgPrice);
    const ok = (cmp(finalRemaining, rules.minQty) < 0 || remUsd < 25) && !(role === 'hedge' && isZero(totalFilled));
    return {
      ok,
      filledQty: totalFilled,
      avgPrice: totalAvg,
      remainingQty: cmp(finalRemaining, '0') > 0 ? finalRemaining : '0',
      attentionReason: ok ? null : (lastError ?? `对冲 3 轮后仍剩余 ${finalRemaining} 未成交（约 $${remUsd.toFixed(1)}）`),
    };
  }

  private async reconcileUnknownHedge(
    hedge: WickHedgeRecord,
    orderReq: OrderRequest,
    positionId: string,
    signal: AbortSignal,
    coldStart: boolean,
  ): Promise<{ settled: boolean; filledQty: string; avgPrice: string | null; reason: string | null }> {
    const binding = this.binanceBinding;
    if (!binding) return { settled: false, filledQty: '0', avgPrice: null, reason: '当前为免 API 观察模式，缺少 Binance 实盘账户绑定' };
    const startAt = this.now();
    const validityMs = this.binance.capabilities.requestValidityMs ?? 10_000;
    let consecutiveNotFound = 0;
    let sawWorkingOrder = hedge.remoteId !== null || !isZero(hedge.filledQty);
    if (hedge.accountedNotional === null) return { settled: false, filledQty: '0', avgPrice: null, reason: 'Binance 原单缺少逐单记账依据，须人工核对' };

    for (let i = 0; i < UNKNOWN_BACKOFF_MS.length; i++) {
      if (signal.aborted) return { settled: false, filledQty: '0', avgPrice: null, reason: '核验被中断' };
      if (!coldStart || i > 0) await this.sleep(UNKNOWN_BACKOFF_MS[i]!, signal);
      if (this.now() - startAt > UNKNOWN_MAX_ELAPSED_MS) break;

      try {
        const report = await this.binance.query(binding, orderReq, { signal, remoteId: hedge.remoteId });
        if (report === null) {
          if (!sawWorkingOrder && this.now() - hedge.sentAt >= validityMs) {
            consecutiveNotFound++;
          } else {
            consecutiveNotFound = 0;
          }

          if (!sawWorkingOrder && consecutiveNotFound >= 2) {
            const snap = await this.binance.account(binding, [hedge.symbol], { signal }).catch(() => null);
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
            if (!curPos) return { settled: false, filledQty: '0', avgPrice: null, reason: '关联仓位缺失' };

            // Aggregate ALL active live positions on this symbol across BOTH Gate & Bitget!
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
            const binSide = curPos.direction === 'long_catch' ? 'short' : 'long';
            const isHedgeMode = snap.positionModes[hedge.symbol] === 'hedge';
            let matched = false;
            let liveDesc = '0';
            let expectedDesc = '0';
            if (isHedgeMode) {
              const livePos = snap.positions.find(p => p.symbol === hedge.symbol && p.side === binSide);
              const liveQty = livePos ? livePos.quantity : '0';
              let expectedSide = '0';
              for (const p of symbolLive) {
                const pBinSide = p.direction === 'long_catch' ? 'short' : 'long';
                if (pBinSide === binSide) expectedSide = add(expectedSide, sub(p.binanceQty, p.binanceClosedQty));
              }
              matched = cmp(liveQty, expectedSide) === 0;
              liveDesc = liveQty;
              expectedDesc = expectedSide;
            } else {
              let liveNet = '0';
              for (const lp of snap.positions) {
                if (lp.symbol !== hedge.symbol) continue;
                liveNet = lp.side === 'long' ? add(liveNet, lp.quantity) : sub(liveNet, lp.quantity);
              }
              let expectedNet = '0';
              for (const p of symbolLive) {
                const rem = sub(p.binanceQty, p.binanceClosedQty);
                expectedNet = p.direction === 'short_catch' ? add(expectedNet, rem) : sub(expectedNet, rem);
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

        consecutiveNotFound = 0;
        sawWorkingOrder = true;

        try {
          hedge = this.settleBinanceReport(hedge.clientOrderId, report);
        } catch (error) {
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
    const positionSide: 'long' | 'short' = pos.direction === 'long_catch' ? 'short' : 'long';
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
    this.onAlert('fault', `【CEX 接针异常转人工】仓位 ${updated ? `${updated.venue.toUpperCase()} ${updated.symbol}` : positionId}：${safeReason}；已冻结开新单并切换 halted，请立即在两所核对持仓`);
    return updated;
  }
}
