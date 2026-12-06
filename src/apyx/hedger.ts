// Binance STRCUSDT 永续对冲与减仓执行器（docs/apyx.md 第 6.3 节）。
// 复用于 oil 配置的 Binance VenueConnector，绝不调用 pnlPositions / ledger（仅原油/海力士/金油白名单）。
// 严守：
// - 单飞串行队列（STRCUSDT 唯一标的），绝不并发双发；
// - L095 / L212：在 beforeSend 内同步落库 apyx_hedges(status='inflight')；
// - L084：开空对冲 3 轮渐进 IOC -> 受控 MARKET；减险 reduceOnly 平空独立 5 轮通道；
// - L039 / L091 / L092 / L093：未知单须满 requestValidityMs、未观察到活动单、连续 2 次干净 null、且后置 account(['STRCUSDT']) 与本地账本完全吻合才判未创建，否则转 attention + halted。
import { randomBytes } from 'node:crypto';
import type { AccountBinding, Instrument, Quote } from '../contracts.ts';
import { VenueError, type OrderReport, type OrderRequest, type VenueConnector } from '../connector.ts';
import { add, cmp, floorToStep, isZero, min, mul, sub } from '../decimal.ts';
import { APYX_HEDGE_SYMBOL } from './contracts.ts';
import type { ApyxExecStore } from './exec-store.ts';
import {
  computeStrcHedgeQty,
  priceAtOffsetBps,
  sanitizeExecError,
  type ApyxExecConfig,
  type ApyxHedgeRecord,
  type ApyxHedgeRole,
  type ApyxPositionRecord,
} from './exec-types.ts';

const RULES_TTL_MS = 60_000;
const BINANCE_TAKER_FEE_RATE = 0.00045;
const MAX_HEDGE_ATTEMPTS = 3;
const MAX_UNWIND_ATTEMPTS = 5;

export interface ApyxHedgerDeps {
  store: ApyxExecStore;
  binance?: VenueConnector;
  binanceBinding?: AccountBinding;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  onAlert?: (category: 'apyx-fault' | 'apyx-progress', text: string) => void;
  onHaltNeeded?: (reason: string) => void;
  log?: (line: string) => void;
}

export interface ApyxHedgeOutcome {
  ok: boolean;
  filledQty: string;
  avgPrice: string | null;
  remainingQty: string;
  attentionReason: string | null;
}

export interface ApyxStrcRulesView {
  symbol: string;
  tickSize: string;
  qtyStep: string;
  minQty: string;
  maxQty: string;
  maxMarketQty: string;
  minNotional: string;
  fetchedAt: number;
}

export interface ApyxHedgeRecoveryReport {
  checked: number;
  settled: number;
  attentionIds: string[];
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const onAbort = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function makeClientOrderId(role: ApyxHedgeRole, attempt: number): string {
  const tag = role === 'hedge' ? 'h' : 'u';
  return `apx-${tag}${attempt}-${randomBytes(5).toString('hex')}`;
}

function weightedAvg(prevQty: string, prevAvg: string | null, addQty: string, addAvg: string): string {
  if (isZero(addQty)) return prevAvg ?? addAvg;
  if (isZero(prevQty) || !prevAvg) return addAvg;
  const total = add(prevQty, addQty);
  const sum = add(mul(prevQty, prevAvg), mul(addQty, addAvg));
  const val = Number(sum) / Number(total);
  return Number.isFinite(val) ? val.toFixed(4) : addAvg;
}

export class ApyxStrcHedger {
  private readonly store: ApyxExecStore;
  private readonly binance?: VenueConnector;
  private readonly binding?: AccountBinding;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly onAlert?: (category: 'apyx-fault' | 'apyx-progress', text: string) => void;
  private readonly onHaltNeeded?: (reason: string) => void;
  private readonly log: (line: string) => void;

  private queueTail: Promise<unknown> = Promise.resolve();
  private inflightCount = 0;
  private cachedRules: ApyxStrcRulesView | null = null;
  private lastQuote: { bid: string; ask: string; spreadBps: number; receivedAt: number } | null = null;

  constructor(deps: ApyxHedgerDeps) {
    this.store = deps.store;
    this.binance = deps.binance;
    this.binding = deps.binanceBinding;
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? defaultSleep;
    this.onAlert = deps.onAlert;
    this.onHaltNeeded = deps.onHaltNeeded;
    this.log = deps.log ?? (line => process.stderr.write(`[apyx-hedger] ${line}\n`));
  }

  configured(): boolean {
    return Boolean(this.binance && this.binding);
  }

  accountId(): string | null {
    return this.binding?.accountId ?? null;
  }

  accountMode(): string | null {
    return this.binding?.accountMode ?? null;
  }

  activeInFlightCount(): number {
    return this.inflightCount;
  }

  /** 停机排空期间等待当前在途对冲任务完成（有超时上限，不轮询）。 */
  async waitIdle(timeoutMs = 5_000): Promise<void> {
    if (this.inflightCount === 0) return;
    await Promise.race([
      this.queueTail,
      this.sleep(timeoutMs),
    ]);
  }

  lastRules(): ApyxStrcRulesView | null {
    return this.cachedRules;
  }

  lastBook(): { bid: string; ask: string; spreadBps: number; receivedAt: number } | null {
    return this.lastQuote;
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = async (): Promise<T> => {
      this.inflightCount++;
      try { return await fn(); } finally { this.inflightCount--; }
    };
    const next = this.queueTail.then(run, run);
    this.queueTail = next.catch(() => undefined);
    return next;
  }

  async readRules(signal: AbortSignal, force = false): Promise<ApyxStrcRulesView> {
    if (!this.binance) throw new Error('未配置 Binance 执行账户（需先在配置中启用 oil 的 Binance 账户）');
    const t = this.now();
    if (!force && this.cachedRules && t - this.cachedRules.fetchedAt < RULES_TTL_MS) {
      return this.cachedRules;
    }
    const inst: Instrument = await this.binance.instrument(APYX_HEDGE_SYMBOL, { signal });
    const view: ApyxStrcRulesView = {
      symbol: APYX_HEDGE_SYMBOL,
      tickSize: inst.tickSize,
      qtyStep: inst.quantityStep,
      minQty: inst.minQuantity,
      maxQty: inst.maxQuantity ?? '100000',
      maxMarketQty: inst.maxMarketQuantity ?? inst.maxQuantity ?? '100000',
      minNotional: inst.minNotional ?? '5',
      fetchedAt: this.now(),
    };
    this.cachedRules = view;
    return view;
  }

  async readBook(signal: AbortSignal, maxAgeMs = 15_000): Promise<{ bid: string; ask: string; spreadBps: number; receivedAt: number }> {
    if (!this.binance) throw new Error('未配置 Binance 执行账户');
    const quote: Quote = await this.binance.quote(APYX_HEDGE_SYMBOL, { signal });
    if (quote.complete === false) {
      throw new Error('Binance STRCUSDT 盘口不完整（缺买一或卖一）');
    }
    const bidNum = Number(quote.bid);
    const askNum = Number(quote.ask);
    if (!Number.isFinite(bidNum) || !Number.isFinite(askNum) || bidNum <= 0 || askNum < bidNum) {
      throw new Error('Binance STRCUSDT 盘口价格无效');
    }
    const t = this.now();
    if (quote.sourceTime !== null && quote.sourceTime > t + 10_000) {
      throw new Error('Binance STRCUSDT 盘口来源时间异常超前');
    }
    if (t - quote.receivedAt > maxAgeMs) {
      throw new Error(`Binance STRCUSDT 盘口已过期（${Math.round((t - quote.receivedAt) / 1000)}s）`);
    }
    const spreadBps = ((askNum - bidNum) / ((askNum + bidNum) / 2)) * 10_000;
    const book = { bid: quote.bid, ask: quote.ask, spreadBps: Math.round(spreadBps * 10) / 10, receivedAt: quote.receivedAt };
    this.lastQuote = book;
    return book;
  }

  /**
   * 挂 CoW 买单前的最小对冲量硬预检（L208）：
   * 保证该档成交后折算的 STRCUSDT 空单满足 Binance minQty 与 minNotional * 1.25，避免成交后因量太小而裸露。
   */
  checkTierHedgeable(params: {
    amountUsdc: number;
    limitPriceUsd: number;
    anchorCr: number;
    hedgeRatio: number;
    strcRefPrice: string;
    rules: ApyxStrcRulesView;
  }): { ok: boolean; qty: string; notionalUsd: number; reason: string | null } {
    const estApxRaw = BigInt(Math.round((params.amountUsdc / params.limitPriceUsd) * 1e6)) * 10n ** 12n;
    const { qty, targetNotionalUsd } = computeStrcHedgeQty({
      filledApxRaw: estApxRaw,
      anchorCr: params.anchorCr,
      hedgeRatio: params.hedgeRatio,
      strcRefPrice: params.strcRefPrice,
      qtyStep: params.rules.qtyStep,
    });
    if (isZero(qty) || cmp(qty, params.rules.minQty) < 0) {
      return {
        ok: false,
        qty,
        notionalUsd: targetNotionalUsd,
        reason: `按对冲率 ${(params.hedgeRatio * 100).toFixed(0)}% 折算 STRCUSDT 数量 ${qty} 低于 Binance 最小下单量 ${params.rules.minQty}`,
      };
    }
    const requiredNotional = Number(params.rules.minNotional) * 1.25;
    if (targetNotionalUsd < requiredNotional) {
      return {
        ok: false,
        qty,
        notionalUsd: targetNotionalUsd,
        reason: `折算 STRCUSDT 对冲名义 $${targetNotionalUsd.toFixed(1)} 低于 Binance 安全下限 $${requiredNotional.toFixed(1)}`,
      };
    }
    return { ok: true, qty, notionalUsd: targetNotionalUsd, reason: null };
  }

  /** 对冲某个新成交或补增的 apxUSD 持仓（开空 STRCUSDT）。 */
  hedgePosition(positionId: string, config: ApyxExecConfig, signal: AbortSignal): Promise<ApyxHedgeOutcome> {
    return this.enqueue(() => this.runLeg({ positionId, role: 'hedge', targetQtyOverride: null, config, signal }));
  }

  /** 平清对应比例或全部的 STRCUSDT 空单（reduceOnly 买平，独立 5 轮减险通道 L084）。 */
  unwindShort(positionId: string, targetCloseQty: string, config: ApyxExecConfig, signal: AbortSignal, manualClose = false): Promise<ApyxHedgeOutcome> {
    return this.enqueue(() => this.runLeg({ positionId, role: 'unwind', targetQtyOverride: targetCloseQty, config, signal, manualClose }));
  }

  /** 冷启动或故障恢复：核查全部处于 inflight / unknown 的 Binance 委托（L039 / L091 / L092 / L093）。 */
  recoverUnsettledHedges(signal: AbortSignal): Promise<ApyxHedgeRecoveryReport> {
    return this.enqueue(async () => {
      const unsettled = this.store.listUnsettledHedges();
      const attentionIds: string[] = [];
      let settled = 0;
      for (const hedge of unsettled) {
        if (hedge.mode === 'observe') {
          this.store.updateHedge({ ...hedge, status: 'canceled', ackAt: this.now(), error: '重启清理未结观察对冲' });
          settled++;
          continue;
        }
        const pos = this.store.getPosition(hedge.positionId);
        if (!pos) {
          this.store.updateHedge({ ...hedge, status: 'canceled', ackAt: this.now(), error: '关联仓位缺失' });
          settled++;
          continue;
        }
        if (!this.binance || !this.binding) {
          const reason = `重启发现未结实盘 STRC 对冲单 ${hedge.clientOrderId}，但 Binance 执行账户未装配，需人工核对`;
          this.escalateAttention(pos.id, reason);
          attentionIds.push(pos.id);
          continue;
        }
        const orderReq: OrderRequest = {
          clientOrderId: hedge.clientOrderId,
          symbol: hedge.symbol,
          side: hedge.side,
          positionSide: 'short',
          quantity: hedge.qty,
          type: hedge.orderType === 'MARKET' ? 'market' : 'limit',
          limitPrice: hedge.limitPrice,
          timeInForce: 'ioc',
          reduceOnly: hedge.reduceOnly,
        };
        const res = await this.reconcileUnknownHedge(hedge, orderReq, pos.id, signal, true, hedge.remoteId !== null);
        if (res.settled) {
          settled++;
        } else {
          const reason = res.reason ?? `重启核验 Binance 委托 ${hedge.clientOrderId} 未结清，需人工核对`;
          this.escalateAttention(pos.id, reason);
          attentionIds.push(pos.id);
        }
      }
      return { checked: unsettled.length, settled, attentionIds };
    });
  }

  private async runLeg(params: {
    positionId: string;
    role: ApyxHedgeRole;
    targetQtyOverride: string | null;
    config: ApyxExecConfig;
    signal: AbortSignal;
    manualClose?: boolean;
  }): Promise<ApyxHedgeOutcome> {
    const { positionId, role, targetQtyOverride, config, signal } = params;
    const canSend = (pos: ApyxPositionRecord | null): pos is ApyxPositionRecord =>
      pos !== null && (role === 'hedge' ? pos.status === 'hedging'
        : pos.status === 'hedged' || pos.status === 'unwinding' || (pos.status === 'attention' && params.manualClose === true));
    const blocked = '持仓状态已变化，请核对成交与 STRC 对冲';
    let pos = this.store.getPosition(positionId);
    if (!canSend(pos)) {
      return { ok: false, filledQty: '0', avgPrice: null, remainingQty: '0', attentionReason: blocked };
    }

    const side: 'buy' | 'sell' = role === 'hedge' ? 'sell' : 'buy';
    const reduceOnly = role === 'unwind';

    // 观察模式：仅用最新公开/连接器报价模拟，绝不调用 Binance 下单接口
    if (pos.mode === 'observe') {
      const refStr = this.lastQuote
        ? (side === 'buy' ? this.lastQuote.ask : this.lastQuote.bid)
        : '98.00';
      const step = this.cachedRules?.qtyStep ?? '0.01';
      const tick = this.cachedRules?.tickSize ?? '0.01';
      let targetQty = targetQtyOverride;
      if (targetQty === null) {
        const computed = computeStrcHedgeQty({
          filledApxRaw: BigInt(pos.apxQtyRaw),
          anchorCr: pos.anchorCrAtEntry,
          hedgeRatio: pos.hedgeRatio,
          strcRefPrice: refStr,
          qtyStep: step,
        });
        const delta = sub(computed.qty, pos.hedgedStrcQty);
        targetQty = cmp(delta, '0') > 0 ? floorToStep(delta, step) : '0';
        this.store.updatePosition({ ...pos, targetStrcQty: computed.qty, updatedAt: this.now() });
      }
      const sendQty = floorToStep(targetQty, step);
      if (isZero(sendQty)) {
        return { ok: true, filledQty: '0', avgPrice: null, remainingQty: '0', attentionReason: null };
      }
      const simAvg = priceAtOffsetBps(refStr, side === 'buy' ? 5 : -5, tick, side === 'buy' ? 'ceil' : 'floor');
      const feeUsd = Number((Number(mul(sendQty, simAvg)) * BINANCE_TAKER_FEE_RATE).toFixed(4));
      const t = this.now();
      this.store.saveHedgeAndAccruePosition({
        clientOrderId: makeClientOrderId(role, 1),
        positionId,
        mode: 'observe',
        role,
        attempt: 1,
        symbol: APYX_HEDGE_SYMBOL,
        side,
        positionSide: 'short',
        reduceOnly,
        orderType: 'LIMIT_IOC',
        limitPrice: simAvg,
        qty: sendQty,
        filledQty: sendQty,
        avgPrice: simAvg,
        feeUsd,
        status: 'filled',
        remoteId: `obs-${t}`,
        sentAt: t,
        ackAt: t,
        error: null,
      }, t);
      return { ok: true, filledQty: sendQty, avgPrice: simAvg, remainingQty: '0', attentionReason: null };
    }

    // 实盘模式
    if (!this.binance || !this.binding) {
      const reason = '未配置 Binance 执行账户，无法执行实盘 STRCUSDT 对冲/平仓';
      this.escalateAttention(positionId, reason);
      return { ok: false, filledQty: '0', avgPrice: null, remainingQty: targetQtyOverride ?? '0', attentionReason: reason };
    }

    let rules: ApyxStrcRulesView;
    try {
      rules = await this.readRules(signal);
    } catch (error) {
      const reason = `无法读取 Binance STRCUSDT 合约规则：${sanitizeExecError(error)}`;
      this.escalateAttention(positionId, reason);
      return { ok: false, filledQty: '0', avgPrice: null, remainingQty: targetQtyOverride ?? '0', attentionReason: reason };
    }

    let book: { bid: string; ask: string; spreadBps: number; receivedAt: number };
    try {
      book = await this.readBook(signal, config.maxStrcStaleSec * 1000);
    } catch (error) {
      const reason = `无法读取新鲜 Binance STRCUSDT 盘口：${sanitizeExecError(error)}`;
      this.escalateAttention(positionId, reason);
      return { ok: false, filledQty: '0', avgPrice: null, remainingQty: targetQtyOverride ?? '0', attentionReason: reason };
    }

    pos = this.store.getPosition(positionId);
    if (!canSend(pos)) return { ok: false, filledQty: '0', avgPrice: null, remainingQty: '0', attentionReason: blocked };
    let desiredQty: string;
    if (role === 'hedge') {
      const computed = computeStrcHedgeQty({
        filledApxRaw: BigInt(pos.apxQtyRaw),
        anchorCr: pos.anchorCrAtEntry,
        hedgeRatio: pos.hedgeRatio,
        strcRefPrice: book.bid,
        qtyStep: rules.qtyStep,
      });
      const updatedTarget = cmp(computed.qty, pos.targetStrcQty) > 0 ? computed.qty : pos.targetStrcQty;
      if (updatedTarget !== pos.targetStrcQty) {
        this.store.updatePosition({ ...pos, targetStrcQty: updatedTarget, updatedAt: this.now() });
      }
      const gap = sub(updatedTarget, pos.hedgedStrcQty);
      desiredQty = cmp(gap, '0') > 0 ? floorToStep(gap, rules.qtyStep) : '0';
    } else {
      const netOpenShort = sub(pos.hedgedStrcQty, pos.unwoundStrcQty);
      const rawTarget = targetQtyOverride ?? netOpenShort;
      const capped = cmp(rawTarget, netOpenShort) > 0 ? netOpenShort : rawTarget;
      desiredQty = cmp(capped, '0') > 0 ? floorToStep(capped, rules.qtyStep) : '0';
    }

    if (isZero(desiredQty) || cmp(desiredQty, rules.minQty) < 0) {
      // 严禁把完全零对冲的裸露实盘仓位误标为 hedged
      if (role === 'hedge' && isZero(pos.hedgedStrcQty)) {
        const reason = `折算 STRCUSDT 对冲量（${desiredQty}）低于最小下单量 ${rules.minQty}，仓位完全未对冲，已转人工核对并停机`;
        this.escalateAttention(positionId, reason);
        return { ok: false, filledQty: '0', avgPrice: null, remainingQty: desiredQty, attentionReason: reason };
      }
      return { ok: true, filledQty: '0', avgPrice: null, remainingQty: desiredQty, attentionReason: null };
    }

    const maxAttempts = role === 'unwind' ? MAX_UNWIND_ATTEMPTS : MAX_HEDGE_ATTEMPTS;
    let remaining = desiredQty;
    let totalFilled = '0';
    let totalAvg: string | null = null;
    let lastError: string | null = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (isZero(remaining) || cmp(remaining, rules.minQty) < 0) break;

      if (attempt > 1) {
        try {
          book = await this.readBook(signal, config.maxStrcStaleSec * 1000);
        } catch (error) {
          lastError = `重读 Binance STRCUSDT 盘口失败：${sanitizeExecError(error)}`;
          if (attempt < maxAttempts) await this.sleep(500, signal);
          continue;
        }
      }

      const refPrice = side === 'buy' ? book.ask : book.bid;
      const useMarket = role === 'hedge'
        ? attempt === MAX_HEDGE_ATTEMPTS
        : attempt >= 4;

      const capQty = useMarket ? rules.maxMarketQty : rules.maxQty;
      const sendQty = floorToStep(min(remaining, capQty), rules.qtyStep);
      if (isZero(sendQty) || cmp(sendQty, rules.minQty) < 0) break;

      if (!reduceOnly && cmp(mul(sendQty, refPrice), rules.minNotional) < 0) {
        lastError = `剩余对冲名义低于 Binance 最小下单额 ${rules.minNotional}`;
        break;
      }

      if (useMarket) {
        if (!config.hedgeMarketFallback && role === 'hedge') {
          lastError = '两轮 IOC 对冲未全成，且已关闭市价兜底';
          break;
        }
        const spreadLimit = role === 'unwind' ? Math.max(config.hedgeMaxSpreadBps * 2, 250) : config.hedgeMaxSpreadBps;
        if (book.spreadBps >= spreadLimit) {
          lastError = `Binance STRCUSDT 盘口点差过大（${book.spreadBps.toFixed(1)} bps >= ${spreadLimit} bps），拒绝市价兜底`;
          if (attempt < maxAttempts) await this.sleep(800, signal);
          continue;
        }
      }

      const slipBps = attempt === 1
        ? config.hedgeSlip1Bps
        : attempt === 2
          ? config.hedgeSlip2Bps
          : Math.min(500, config.hedgeSlip2Bps * 2);
      const limitPrice = useMarket
        ? null
        : priceAtOffsetBps(refPrice, side === 'buy' ? slipBps : -slipBps, rules.tickSize, side === 'buy' ? 'ceil' : 'floor');
      const clientOrderId = makeClientOrderId(role, attempt);
      const orderReq: OrderRequest = {
        clientOrderId,
        symbol: APYX_HEDGE_SYMBOL,
        side,
        positionSide: 'short',
        quantity: sendQty,
        type: useMarket ? 'market' : 'limit',
        limitPrice,
        timeInForce: 'ioc',
        reduceOnly,
      };

      const rec: ApyxHedgeRecord = {
        clientOrderId,
        positionId,
        mode: 'live',
        role,
        attempt,
        symbol: APYX_HEDGE_SYMBOL,
        side,
        positionSide: 'short',
        reduceOnly,
        orderType: useMarket ? 'MARKET' : 'LIMIT_IOC',
        limitPrice,
        qty: sendQty,
        filledQty: '0',
        avgPrice: null,
        feeUsd: null,
        status: 'inflight',
        remoteId: null,
        sentAt: this.now(),
        ackAt: null,
        error: null,
      };

      let persisted = false;
      let report: OrderReport | null = null;
      let placeError: unknown = null;
      try {
        // L095 / L212：在 beforeSend 同步刷新 sentAt 并幂等落盘 inflight（兼容 Binance -1021 校时重试）
        report = await this.binance.place(this.binding, orderReq, {
          signal,
          expectedAssetClass: 'equity',
          beforeSend: () => {
            if (!canSend(this.store.getPosition(positionId))) throw new Error(blocked);
            rec.sentAt = this.now();
            this.store.tx(() => {
              this.store.upsertHedgeInflight(rec);
            });
            persisted = true;
          },
        });
      } catch (error) {
        if (!persisted && !canSend(this.store.getPosition(positionId))) {
          return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: blocked };
        }
        placeError = error;
      }

      if (report !== null) {
        const ackAt = this.now();
        const filled = report.filledQuantity;
        const avg = report.averagePrice;
        const feeUsd = !isZero(filled) && avg ? Number((Number(mul(filled, avg)) * BINANCE_TAKER_FEE_RATE).toFixed(4)) : null;

        // 严禁将非终态回执（NEW / PARTIALLY_FILLED）误判为 canceled 立即重发，必须转查证直至终态
        if (!report.terminal) {
          let saved: { hedge: ApyxHedgeRecord; deltaQty: string };
          try {
            saved = this.store.saveHedgeAndAccruePosition({
              ...rec,
              filledQty: filled,
              avgPrice: avg,
              feeUsd,
              status: 'unknown',
              remoteId: report.remoteId,
              ackAt,
              error: '交易所返回非终态回执，进入查证',
            }, ackAt);
          } catch (dbErr) {
            const reason = `Binance 非终态回执（${clientOrderId}）落库失败，立即停机防重复发单：${sanitizeExecError(dbErr)}`;
            this.log(reason);
            this.onHaltNeeded?.(reason);
            this.onAlert?.('apyx-fault', `【Apyx 数据库写失败】${reason}`);
            return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: reason };
          }
          if (!isZero(saved.deltaQty) && avg) {
            totalAvg = weightedAvg(totalFilled, totalAvg, saved.deltaQty, avg);
            totalFilled = add(totalFilled, saved.deltaQty);
            remaining = floorToStep(sub(remaining, saved.deltaQty), rules.qtyStep);
          }
          const recov = await this.reconcileUnknownHedge(saved.hedge, orderReq, positionId, signal, false, true);
          if (!recov.settled) {
            const reason = recov.reason ?? `Binance 非终态委托 ${clientOrderId} 查证未结清`;
            this.escalateAttention(positionId, reason);
            return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: reason };
          }
          if (!isZero(recov.deltaQty) && recov.avgPrice) {
            totalAvg = weightedAvg(totalFilled, totalAvg, recov.deltaQty, recov.avgPrice);
            totalFilled = add(totalFilled, recov.deltaQty);
            remaining = floorToStep(sub(remaining, recov.deltaQty), rules.qtyStep);
          }
          continue;
        }

        const status: ApyxHedgeRecord['status'] =
          report.status === 'filled' ? 'filled'
            : !isZero(filled) ? 'partial'
              : report.status === 'rejected' ? 'rejected'
                : 'canceled';

        // L095 / L212：回执落盘与仓位累加单事务提交，且置于 place() 网络 catch 之外，写库失败直接停机告警而不改写为 unknown
        let saved: { hedge: ApyxHedgeRecord; deltaQty: string };
        try {
          saved = this.store.saveHedgeAndAccruePosition({
            ...rec,
            filledQty: filled,
            avgPrice: avg,
            feeUsd,
            status,
            remoteId: report.remoteId,
            ackAt,
            error: null,
          }, ackAt);
        } catch (dbErr) {
          const reason = `Binance 成交回执（${clientOrderId}，filled=${filled}）落库失败，立即停机防重复对冲：${sanitizeExecError(dbErr)}`;
          this.log(reason);
          this.onHaltNeeded?.(reason);
          this.onAlert?.('apyx-fault', `【Apyx 数据库写失败】${reason}`);
          return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: reason };
        }

        if (!isZero(saved.deltaQty) && avg) {
          totalAvg = weightedAvg(totalFilled, totalAvg, saved.deltaQty, avg);
          totalFilled = add(totalFilled, saved.deltaQty);
          remaining = floorToStep(sub(remaining, saved.deltaQty), rules.qtyStep);
        }
      } else {
        const errAt = this.now();
        const msg = sanitizeExecError(placeError);
        lastError = msg;

        if (!persisted) {
          const reason = `对冲单未发出即中止：${msg}`;
          this.escalateAttention(positionId, reason);
          return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: reason };
        }

        if (placeError instanceof VenueError && (placeError.kind === 'rejected' || placeError.kind === 'not-sent')) {
          this.store.updateHedge({ ...rec, status: 'rejected', ackAt: errAt, error: msg });
          if (attempt < maxAttempts) await this.sleep(300, signal);
          continue;
        }

        // 未知结果：严禁直接重发，走 L039/L091/L092/L093 严格查证
        const unknownRec: ApyxHedgeRecord = { ...rec, status: 'unknown', ackAt: errAt, error: msg };
        this.store.updateHedge(unknownRec);
        const recov = await this.reconcileUnknownHedge(unknownRec, orderReq, positionId, signal, false, false);
        if (!recov.settled) {
          const reason = recov.reason ?? `Binance 委托 ${clientOrderId} 结果未知且查证未结清`;
          this.escalateAttention(positionId, reason);
          return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: reason };
        }
        if (!isZero(recov.deltaQty) && recov.avgPrice) {
          totalAvg = weightedAvg(totalFilled, totalAvg, recov.deltaQty, recov.avgPrice);
          totalFilled = add(totalFilled, recov.deltaQty);
          remaining = floorToStep(sub(remaining, recov.deltaQty), rules.qtyStep);
        }
      }
    }

    const finalRemaining = cmp(remaining, '0') > 0 ? remaining : '0';
    const remUsd = Number(finalRemaining) * Number(book.ask);
    const latestPos = this.store.getPosition(positionId);
    const hasAnyHedge = latestPos ? !isZero(latestPos.hedgedStrcQty) : !isZero(totalFilled);
    // unwind（减险平空）仅当残余为 0 或严格低于 minQty 才判完成，避免 >=minQty 且 <$15 残仓卡死无法结清
    const ok = role === 'unwind'
      ? (isZero(finalRemaining) || cmp(finalRemaining, rules.minQty) < 0)
      : ((isZero(finalRemaining) || cmp(finalRemaining, rules.minQty) < 0 || remUsd < 15) && hasAnyHedge);
    if (!ok) {
      const reason = lastError ?? `Binance STRCUSDT ${role === 'hedge' ? '开空对冲' : '平空减仓'}后仍剩余 ${finalRemaining}（约 $${remUsd.toFixed(1)}）`;
      this.escalateAttention(positionId, reason);
      return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: finalRemaining, attentionReason: reason };
    }
    return { ok: true, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: finalRemaining, attentionReason: null };
  }

  /**
   * L039 / L091 / L092 / L093 严格未知单查证：
   * 1) 有界查单（最多 6 次退避）；任一次观察到活动单（含跨重启留存 remoteId）即永不按“查无”判拒绝；瞬态读失败清零连续空读计数；
   * 2) 仅当 elapsed >= requestValidityMs、!sawWorkingOrder、consecutiveNotFound >= 2 时，
   *    后置重读 binance.account(binding, ['STRCUSDT']) 并核对无挂单、无同标的兄弟未结/异常仓、
   *    且交易所实际空仓与本地已记账净空仓精确相等，才判定未创建。
   */
  private async reconcileUnknownHedge(
    hedge: ApyxHedgeRecord,
    orderReq: OrderRequest,
    positionId: string,
    signal: AbortSignal,
    isBootRecovery: boolean,
    initialSawWorking = false,
  ): Promise<{ settled: boolean; filledQty: string; deltaQty: string; avgPrice: string | null; feeUsd: number; reason: string | null }> {
    if (!this.binance || !this.binding) {
      return { settled: false, filledQty: '0', deltaQty: '0', avgPrice: null, feeUsd: 0, reason: 'Binance 连接器不可用' };
    }
    const validityMs = Math.max(10_000, this.binance.capabilities.requestValidityMs ?? 10_000);
    const delays = isBootRecovery ? [0, 1500, 3000, 5000] : [1000, 2000, 3500, 5000, 6000, 7000];
    let current = hedge;
    let sawWorkingOrder = initialSawWorking || current.remoteId !== null;
    let consecutiveNotFound = 0;
    let totalDelta = '0';
    let lastAvg = current.avgPrice;

    for (const delay of delays) {
      if (signal.aborted) break;
      if (delay > 0) await this.sleep(delay, signal);
      if (signal.aborted) break;
      try {
        const report = await this.binance.query(this.binding, orderReq, {
          signal,
          remoteId: current.remoteId,
          expectedAssetClass: 'equity',
        });
        if (report === null) {
          consecutiveNotFound++;
          const elapsed = this.now() - current.sentAt;
          if (!sawWorkingOrder && consecutiveNotFound >= 2 && elapsed >= validityMs) {
            const verify = await this.verifyZeroImpactOnAccount(current.clientOrderId, positionId, signal);
            if (verify.confirmedUncreated) {
              this.store.updateHedge({
                ...current,
                status: 'rejected',
                ackAt: this.now(),
                error: '满请求有效期连续查无且后置账户空仓/净仓核对一致，确认未创建',
              });
              return { settled: true, filledQty: '0', deltaQty: '0', avgPrice: null, feeUsd: 0, reason: null };
            }
            return { settled: false, filledQty: current.filledQty, deltaQty: totalDelta, avgPrice: lastAvg, feeUsd: current.feeUsd ?? 0, reason: verify.reason };
          }
          continue;
        }

        // 查到委托回报
        consecutiveNotFound = 0;
        const filled = report.filledQuantity;
        const avg = report.averagePrice;
        const feeUsd = !isZero(filled) && avg ? Number((Number(mul(filled, avg)) * BINANCE_TAKER_FEE_RATE).toFixed(4)) : 0;
        const t = this.now();

        if (!report.terminal) {
          sawWorkingOrder = true;
          const partialSaved = this.store.saveHedgeAndAccruePosition({
            ...current,
            filledQty: filled,
            avgPrice: avg ?? current.avgPrice,
            feeUsd: feeUsd > 0 ? feeUsd : current.feeUsd,
            remoteId: report.remoteId,
            ackAt: t,
          }, t);
          current = partialSaved.hedge;
          if (!isZero(partialSaved.deltaQty) && (avg ?? current.avgPrice)) {
            lastAvg = weightedAvg(totalDelta, lastAvg, partialSaved.deltaQty, (avg ?? current.avgPrice)!);
            totalDelta = add(totalDelta, partialSaved.deltaQty);
          }
          continue;
        }

        const finalStatus: ApyxHedgeRecord['status'] =
          report.status === 'filled' ? 'filled'
            : !isZero(filled) ? 'partial'
              : report.status === 'rejected' ? 'rejected'
                : 'canceled';
        const effectiveAvg = avg ?? current.avgPrice;
        const finalSaved = this.store.saveHedgeAndAccruePosition({
          ...current,
          filledQty: filled,
          avgPrice: effectiveAvg,
          feeUsd: feeUsd > 0 ? feeUsd : null,
          status: finalStatus,
          remoteId: report.remoteId,
          ackAt: t,
          error: null,
        }, t);
        if (!isZero(finalSaved.deltaQty) && effectiveAvg) {
          lastAvg = weightedAvg(totalDelta, lastAvg, finalSaved.deltaQty, effectiveAvg);
          totalDelta = add(totalDelta, finalSaved.deltaQty);
        }
        return { settled: true, filledQty: finalSaved.hedge.filledQty, deltaQty: totalDelta, avgPrice: effectiveAvg ?? lastAvg, feeUsd, reason: null };
      } catch (error) {
        // L093：读失败必须清零连续空读计数
        consecutiveNotFound = 0;
        this.log(`核查未知对冲单 ${current.clientOrderId} 读失败：${sanitizeExecError(error)}`);
      }
    }

    return {
      settled: false,
      filledQty: current.filledQty,
      deltaQty: totalDelta,
      avgPrice: lastAvg,
      feeUsd: current.feeUsd ?? 0,
      reason: `Binance 委托 ${current.clientOrderId} 有界核查未达终态${sawWorkingOrder ? '（曾观测到活动挂单）' : ''}，请人工核对`,
    };
  }

  /** L091：在连续查无之后读取最新账户快照，证明交易所仓位与本地已记账净空仓完全一致。 */
  private async verifyZeroImpactOnAccount(
    clientOrderId: string,
    positionId: string,
    signal: AbortSignal,
  ): Promise<{ confirmedUncreated: boolean; reason: string | null }> {
    if (!this.binance || !this.binding) {
      return { confirmedUncreated: false, reason: 'Binance 连接器不可用' };
    }
    // 排除同标的存在其他未结对冲或待人工确认仓位
    const otherUnsettled = this.store.listUnsettledHedges().filter(h => h.clientOrderId !== clientOrderId && h.mode === 'live');
    if (otherUnsettled.length > 0) {
      return { confirmedUncreated: false, reason: `存在其他未结 STRC 对冲单（${otherUnsettled[0]!.clientOrderId}），拒绝按账户净仓推定未创建` };
    }
    const activePositions = this.store.listActivePositions('live');
    if (activePositions.some(p => p.id !== positionId && p.status === 'attention')) {
      return { confirmedUncreated: false, reason: '存在其他待人工核对的 STRC 持仓，拒绝按账户净仓推定未创建' };
    }

    let snap;
    try {
      snap = await this.binance.account(this.binding, [APYX_HEDGE_SYMBOL], { signal });
    } catch (error) {
      return { confirmedUncreated: false, reason: `后置账户核对读取失败：${sanitizeExecError(error)}` };
    }
    const openForSym = snap.openOrders.filter(o => o.symbol === APYX_HEDGE_SYMBOL);
    if (openForSym.length > 0) {
      return { confirmedUncreated: false, reason: `Binance 账户仍有 ${openForSym.length} 笔 STRCUSDT 活动挂单，拒绝判未创建` };
    }
    // 兼容 one-way 与 hedge 模式：不能存在 STRCUSDT 多头，且实际空头须等于本地全部活跃仓净空头之和
    const longRow = snap.positions.find(p => p.symbol === APYX_HEDGE_SYMBOL && p.side === 'long');
    if (longRow && !isZero(longRow.quantity)) {
      return { confirmedUncreated: false, reason: `Binance 账户存在未预期 STRCUSDT 多头 ${longRow.quantity}，转人工核对` };
    }
    const shortRow = snap.positions.find(p => p.symbol === APYX_HEDGE_SYMBOL && p.side === 'short');
    const remoteShort = shortRow ? shortRow.quantity : '0';
    let localNetShort = '0';
    for (const p of activePositions) {
      const net = sub(p.hedgedStrcQty, p.unwoundStrcQty);
      if (cmp(net, '0') > 0) localNetShort = add(localNetShort, net);
    }
    if (cmp(remoteShort, localNetShort) !== 0) {
      return {
        confirmedUncreated: false,
        reason: `Binance STRCUSDT 实际空仓（${remoteShort}）与本地账本净空仓（${localNetShort}）不一致，可能已成交，转人工核对`,
      };
    }
    return { confirmedUncreated: true, reason: null };
  }

  private escalateAttention(positionId: string, reason: string): void {
    this.store.tx(() => {
      const pos = this.store.getPosition(positionId);
      if (pos && pos.status !== 'closed') {
        this.store.updatePosition({
          ...pos,
          status: 'attention',
          attentionReason: reason,
          updatedAt: this.now(),
        });
      }
    });
    this.onHaltNeeded?.(reason);
    this.onAlert?.('apyx-fault', `【Apyx STRC 对冲异常】持仓 ${positionId.slice(0, 8)} 已转人工核对并触发停机：${reason}`);
  }
}
