// Binance STRCUSDT 永续对冲与减仓执行器（docs/apyx.md 第 6.3 节）。
// 复用于 oil 配置的 Binance VenueConnector，绝不调用 pnlPositions / ledger（仅原油/海力士/金油白名单）。
// 严守：
// - 单飞串行队列（STRCUSDT 唯一标的），绝不并发双发；
// - L095 / L212：在 beforeSend 内同步落库 apyx_hedges(status='inflight')；
// - L084：开空对冲 3 轮渐进 IOC -> 受控 MARKET；减险 reduceOnly 平空独立 5 轮通道；
// - L039 / L091 / L092 / L093：未知单须满 requestValidityMs、未观察到活动单、连续 2 次干净 null、且后置 account(['STRCUSDT']) 与本地账本完全吻合才判未创建，否则转 attention + halted。
import { randomBytes } from 'node:crypto';
import type { AccountBinding, AccountSnapshot, Instrument, Quote } from '../contracts.ts';
import { VenueError, type OrderReport, type OrderRequest, type VenueConnector } from '../connector.ts';
import { add, cmp, floorToStep, fromUnits, isZero, min, mul, sub, units } from '../decimal.ts';
import { APYX_HEDGE_SYMBOL } from './contracts.ts';
import type { ApyxExecStore } from './exec-store.ts';
import {
  computeStrcHedgeQty,
  estimatedStrcFeeUsd,
  hedgeAccountKey,
  isPositionApxCleared,
  priceAtOffsetBps,
  sanitizeExecError,
  type ApyxExecConfig,
  type ApyxHedgeRecord,
  type ApyxHedgeRole,
  type ApyxPositionRecord,
} from './exec-types.ts';

const RULES_TTL_MS = 60_000;
const MAX_HEDGE_ATTEMPTS = 3;
const MAX_UNWIND_ATTEMPTS = 5;

interface UnwindGap {
  numerator: bigint;
  denominator: bigint;
}

function unwindAtStep(gap: UnwindGap, step: string): string {
  const tick = units(step);
  return fromUnits(gap.numerator / (gap.denominator * tick) * tick);
}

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
  private queueVersion = 0;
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

  accountIssue(pos: ApyxPositionRecord): string | null {
    if (pos.mode !== 'live') return null;
    if (!pos.tradingAddress) return '无法从唯一原买单确认持仓钱包，须人工核对';
    if (!pos.binanceAccountKey) return '持仓缺少原 Binance 账户绑定，须人工核对';
    if (pos.binanceAccountKey !== hedgeAccountKey(this.binding)) return '当前 Binance 账户或模式与持仓原绑定不一致';
    const history = this.store.listHedgesByPosition(pos.id);
    if (history.some(h => h.mode !== 'live' || (h.binanceAccountKey !== pos.binanceAccountKey
      && (h.status === 'unknown' || h.status === 'inflight' || !isZero(h.filledQty))))) {
      return '持仓的已成交或在途 STRC 委托缺少一致的原账户证据，须人工核对';
    }
    return null;
  }

  positionExecutionIssue(pos: ApyxPositionRecord): { code: 'position_fill_pending' | 'position_buy_unverified' | 'position_account_mismatch'; reason: string } | null {
    const state = this.store.positionFillState(pos);
    if (state === 'pending') return { code: 'position_fill_pending', reason: '该仓位的 CoW 实际收付仍待最终链核实，请稍后重试' };
    const account = this.accountIssue(pos);
    if (state === 'missing') return { code: 'position_buy_unverified', reason: ['缺少已核对实际收付的唯一原 CoW 买单', account].filter(Boolean).join('，') };
    return account ? { code: 'position_account_mismatch', reason: account } : null;
  }

  /** 在真实私有查询/下单前确定凭据所属 UID；配置内的账户名称不足以证明实际身份。 */
  async readBoundAccount(signal: AbortSignal) {
    if (!this.binding || !this.binance) throw new Error('未配置 Binance 执行账户');
    const account = await this.binance.account(this.binding, [APYX_HEDGE_SYMBOL], { signal });
    if (account.venue !== 'binance' || account.accountId !== this.binding.accountId) {
      throw new Error('Binance 返回的真实账户与原绑定不一致');
    }
    return account;
  }

  netPositionIssue(account: AccountSnapshot, positions = this.store.listActivePositions('live')): string | null {
    const key = hedgeAccountKey(this.binding);
    let local = '0';
    for (const pos of positions) {
      if (!pos.binanceAccountKey) return '仍有原 Binance 账户不明的持仓，无法核清净仓归属';
      if (pos.binanceAccountKey !== key) continue;
      const net = sub(pos.hedgedStrcQty, pos.unwoundStrcQty);
      if (cmp(net, '0') < 0) return '本地 STRC 平空累计超过开空，须人工核对';
      local = add(local, net);
    }
    let remote = '0';
    for (const row of account.positions) {
      if (row.symbol !== APYX_HEDGE_SYMBOL) continue;
      if (row.side === 'long' && !isZero(row.quantity)) return `Binance 账户存在外部 ${APYX_HEDGE_SYMBOL} 多头 ${row.quantity}`;
      if (row.side === 'short') remote = add(remote, row.quantity);
    }
    return cmp(remote, local) === 0 ? null : `Binance 账户 ${APYX_HEDGE_SYMBOL} 空仓（${remote}）与本模块账本（${local}）不一致`;
  }

  private async verifyBeforeSend(positionId: string, role: ApyxHedgeRole, signal: AbortSignal): Promise<void> {
    const key = hedgeAccountKey(this.binding);
    const pending = this.store.listUnsettledHedges().filter(h => h.mode === 'live' && (!h.binanceAccountKey || h.binanceAccountKey === key));
    if (pending.some(h => !h.binanceAccountKey || h.positionId !== positionId || role !== 'unwind' || h.role !== 'unwind')) {
      throw new Error('同账户还有未核清的 STRC 委托，无法确定可下单数量');
    }
    const account = await this.readBoundAccount(signal);
    const issue = this.netPositionIssue(account);
    if (issue) throw new Error(issue);
    if (account.openOrders.some(o => o.symbol === APYX_HEDGE_SYMBOL && !pending.some(h =>
      o.clientOrderId === h.clientOrderId && (h.remoteId === null || h.remoteId === o.remoteId)))) {
      throw new Error('原 Binance 账户存在无法归属的 STRC 挂单，须人工核对');
    }
  }

  private unwindGap(pos: ApyxPositionRecord, manual: boolean): UnwindGap {
    const hedged = units(pos.hedgedStrcQty);
    const total = BigInt(pos.apxQtyRaw);
    const sold = BigInt(pos.apxSoldRaw);
    const fullClose = manual || isPositionApxCleared(pos);
    const denominator = fullClose ? 1n : total;
    const targetNumerator = fullClose ? hedged : hedged * sold;
    let reserved = 0n;
    for (const rec of this.store.listUnsettledHedges()) {
      if (rec.positionId !== pos.id) continue;
      if (rec.role !== 'unwind' || rec.side !== 'buy' || !rec.reduceOnly || rec.symbol !== APYX_HEDGE_SYMBOL
        || rec.binanceAccountKey !== pos.binanceAccountKey) {
        throw new Error('持仓有方向或原账户尚待核对的在途 STRC 委托');
      }
      // 已成交部分已由同一事务计入 unwoundStrcQty；没有均价的回报尚未计入。
      const quantity = units(rec.qty);
      const filled = units(rec.filledQty);
      if (filled < 0n || quantity < filled) throw new Error('在途 STRC 平空单的已成交量超出委托量，须人工核对');
      reserved += quantity - (rec.avgPrice ? filled : 0n);
    }
    return { numerator: targetNumerator - (units(pos.unwoundStrcQty) + reserved) * denominator, denominator };
  }

  activeInFlightCount(): number {
    return this.inflightCount;
  }

  executionVersion(): number {
    return this.queueVersion;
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
    this.queueVersion++;
    const run = async (): Promise<T> => {
      this.inflightCount++;
      try { return await fn(); } finally { this.inflightCount--; this.queueVersion++; }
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
    return this.enqueue(() => this.runLeg({ positionId, role: 'hedge', config, signal }));
  }

  /** 平清对应比例或全部的 STRCUSDT 空单（reduceOnly 买平，独立 5 轮减险通道 L084）。 */
  unwindShort(positionId: string, config: ApyxExecConfig, signal: AbortSignal, manualClose = false): Promise<ApyxHedgeOutcome> {
    return this.enqueue(() => this.runLeg({ positionId, role: 'unwind', config, signal, manualClose }));
  }

  /** 冷启动或故障恢复：核查全部处于 inflight / unknown 的 Binance 委托（L039 / L091 / L092 / L093）。 */
  recoverUnsettledHedges(signal: AbortSignal, positionId?: string): Promise<ApyxHedgeRecoveryReport> {
    return this.enqueue(async () => {
      const unsettled = this.store.listUnsettledHedges().filter(h => positionId === undefined || h.positionId === positionId);
      const attentionIds: string[] = [];
      let settled = 0;
      for (const hedge of unsettled) {
        if (signal.aborted) break;
        if (hedge.mode === 'observe') {
          this.store.updateHedge({ ...hedge, status: 'canceled', ackAt: this.now(), error: '重启清理未结观察对冲' });
          settled++;
          continue;
        }
        const pos = this.store.positionForExecution(hedge.positionId);
        if (!pos) {
          this.store.updateHedge({ ...hedge, error: '关联仓位缺失，保留在途 Binance 委托待人工核对' });
          attentionIds.push(hedge.positionId);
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
        if (signal.aborted) break;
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
    config: ApyxExecConfig;
    signal: AbortSignal;
    manualClose?: boolean;
  }): Promise<ApyxHedgeOutcome> {
    const { positionId, role, config, signal } = params;
    const canSend = (pos: ApyxPositionRecord | null): pos is ApyxPositionRecord =>
      pos !== null && (role === 'hedge' ? pos.status === 'hedging'
        : pos.status === 'hedged' || pos.status === 'unwinding' || (pos.status === 'attention' && params.manualClose === true));
    const blocked = '持仓状态已变化，请核对成交与 STRC 对冲';
    let pos = this.store.positionForExecution(positionId);
    if (!canSend(pos)) {
      return { ok: false, filledQty: '0', avgPrice: null, remainingQty: '0', attentionReason: blocked };
    }

    const side: 'buy' | 'sell' = role === 'hedge' ? 'sell' : 'buy';
    const reduceOnly = role === 'unwind';

    const evidence = this.positionExecutionIssue(pos);
    if (evidence?.code === 'position_fill_pending') return { ok: false, filledQty: '0', avgPrice: null, remainingQty: '0', attentionReason: evidence.reason };
    const issue = evidence?.reason ?? (role === 'hedge' && this.store.listUnsettledHedges().some(h => h.positionId === positionId)
      ? '持仓仍有在途 STRC 委托，须先核清原单再续对冲' : null);
    if (issue || (pos.mode === 'live' && reduceOnly && !params.manualClose && !this.store.hasConfirmedSellTotal(pos))) {
      const reason = issue ?? '累计已卖 apxUSD 与原钱包的已认领卖单不一致，须人工核对';
      this.escalateAttention(positionId, reason);
      return { ok: false, filledQty: '0', avgPrice: null, remainingQty: '0', attentionReason: reason };
    }

    let gap: UnwindGap | null = null;
    if (reduceOnly) {
      try {
        gap = this.unwindGap(pos, params.manualClose === true);
      } catch (error) {
        const reason = sanitizeExecError(error);
        this.escalateAttention(positionId, reason);
        return { ok: false, filledQty: '0', avgPrice: null, remainingQty: '0', attentionReason: reason };
      }
      if (gap.numerator <= 0n) return { ok: true, filledQty: '0', avgPrice: null, remainingQty: '0', attentionReason: null };
    }

    // 观察模式：仅用最新公开/连接器报价模拟，绝不调用 Binance 下单接口
    if (pos.mode === 'observe') {
      const refStr = this.lastQuote
        ? (side === 'buy' ? this.lastQuote.ask : this.lastQuote.bid)
        : '98.00';
      const step = this.cachedRules?.qtyStep ?? '0.01';
      const tick = this.cachedRules?.tickSize ?? '0.01';
      let targetQty: string;
      if (gap) {
        targetQty = unwindAtStep(gap, step);
      } else {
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
      const feeUsd = estimatedStrcFeeUsd(mul(sendQty, simAvg));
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
      return { ok: false, filledQty: '0', avgPrice: null, remainingQty: '0', attentionReason: reason };
    }

    let rules: ApyxStrcRulesView;
    try {
      rules = await this.readRules(signal);
    } catch (error) {
      if (signal.aborted) {
        return { ok: false, filledQty: '0', avgPrice: null, remainingQty: '0', attentionReason: null };
      }
      const reason = `无法读取 Binance STRCUSDT 合约规则：${sanitizeExecError(error)}`;
      this.escalateAttention(positionId, reason);
      return { ok: false, filledQty: '0', avgPrice: null, remainingQty: '0', attentionReason: reason };
    }

    let desiredQty = '0';
    if (gap) {
      desiredQty = unwindAtStep(gap, rules.qtyStep);
      if (isZero(desiredQty) || cmp(desiredQty, rules.minQty) < 0) {
        return { ok: true, filledQty: '0', avgPrice: null, remainingQty: desiredQty, attentionReason: null };
      }
    }

    let book: { bid: string; ask: string; spreadBps: number; receivedAt: number };
    try {
      book = await this.readBook(signal, config.maxStrcStaleSec * 1000);
    } catch (error) {
      if (signal.aborted) {
        return { ok: false, filledQty: '0', avgPrice: null, remainingQty: '0', attentionReason: null };
      }
      const reason = `无法读取新鲜 Binance STRCUSDT 盘口：${sanitizeExecError(error)}`;
      this.escalateAttention(positionId, reason);
      return { ok: false, filledQty: '0', avgPrice: null, remainingQty: '0', attentionReason: reason };
    }

    pos = this.store.getPosition(positionId);
    if (!canSend(pos)) return { ok: false, filledQty: '0', avgPrice: null, remainingQty: '0', attentionReason: blocked };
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
      if (isZero(desiredQty) || cmp(desiredQty, rules.minQty) < 0) {
        if (isZero(pos.hedgedStrcQty)) {
          const reason = `折算 STRCUSDT 对冲量（${desiredQty}）低于最小下单量 ${rules.minQty}，仓位完全未对冲，已转人工核对并停机`;
          this.escalateAttention(positionId, reason);
          return { ok: false, filledQty: '0', avgPrice: null, remainingQty: desiredQty, attentionReason: reason };
        }
        return { ok: true, filledQty: '0', avgPrice: null, remainingQty: desiredQty, attentionReason: null };
      }
    }

    const maxAttempts = role === 'unwind' ? MAX_UNWIND_ATTEMPTS : MAX_HEDGE_ATTEMPTS;
    let remaining = desiredQty;
    let totalFilled = '0';
    let totalAvg: string | null = null;
    let totalValue = 0n;
    let lastError: string | null = null;

    // 每次尝试使用新的 clientOrderId。只计该委托最后已落账的累计回报，含查证中断时的部分成交。
    const countOrder = (order: ApyxHedgeRecord) => {
      if (!order.avgPrice || isZero(order.filledQty)) return;
      totalValue += units(order.filledQty) * units(order.avgPrice);
      totalFilled = add(totalFilled, order.filledQty);
      const qty = units(totalFilled);
      totalAvg = fromUnits((totalValue + qty / 2n) / qty);
      remaining = floorToStep(sub(desiredQty, totalFilled), rules.qtyStep);
    };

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
        binanceAccountKey: pos.binanceAccountKey,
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
        await this.verifyBeforeSend(positionId, role, signal);
        report = await this.binance.place(this.binding, orderReq, {
          signal,
          expectedAssetClass: 'equity',
          beforeSend: () => {
            const current = this.store.getPosition(positionId);
            if (!canSend(current) || current.binanceAccountKey !== rec.binanceAccountKey) throw new Error(blocked);
            const issue = this.positionExecutionIssue(current);
            if (issue) throw new Error(issue.reason);
            rec.sentAt = this.now();
            this.store.tx(() => {
              if (persisted) this.store.upsertHedgeInflight(rec);
              else this.store.insertHedge(rec);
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
        const feeUsd = !isZero(filled) && avg ? estimatedStrcFeeUsd(mul(filled, avg)) : null;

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
          const recov = await this.reconcileUnknownHedge(saved.hedge, orderReq, positionId, signal, false, true);
          countOrder(recov.hedge);
          if (!recov.settled) {
            const reason = recov.reason ?? `Binance 非终态委托 ${clientOrderId} 查证未结清`;
            this.escalateAttention(positionId, reason);
            return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: reason };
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

        countOrder(saved.hedge);
      } else {
        const errAt = this.now();
        const msg = sanitizeExecError(placeError);
        lastError = msg;

        if (!persisted) {
          if (signal.aborted) {
            return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: null };
          }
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
        countOrder(recov.hedge);
        if (!recov.settled) {
          const reason = recov.reason ?? `Binance 委托 ${clientOrderId} 结果未知且查证未结清`;
          this.escalateAttention(positionId, reason);
          return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: reason };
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
  ): Promise<{ settled: boolean; hedge: ApyxHedgeRecord; reason: string | null }> {
    const uncertain = { settled: false, hedge };
    if (!this.binance || !this.binding) {
      return { ...uncertain, reason: 'Binance 连接器不可用' };
    }
    const pos = this.store.positionForExecution(positionId);
    if (!pos || !hedge.binanceAccountKey || this.accountIssue(pos) || hedge.binanceAccountKey !== pos.binanceAccountKey) {
      return { ...uncertain, reason: '在途对冲单、持仓与当前 Binance 原账户绑定缺失或不一致，保留原单待核' };
    }
    if (hedge.symbol !== APYX_HEDGE_SYMBOL || hedge.reduceOnly !== (hedge.role === 'unwind')
      || hedge.side !== (hedge.role === 'unwind' ? 'buy' : 'sell')) {
      return { ...uncertain, reason: '在途 STRC 委托的合约或开平方向与原账不一致，保留原单待核' };
    }
    try {
      await this.readBoundAccount(signal);
    } catch (error) {
      return { ...uncertain, reason: `核对在途委托的 Binance 账户失败：${sanitizeExecError(error)}` };
    }
    const validityMs = Math.max(10_000, this.binance.capabilities.requestValidityMs ?? 10_000);
    const delays = isBootRecovery ? [0, 1500, 3000, 5000] : [1000, 2000, 3500, 5000, 6000, 7000];
    let current = hedge;
    let sawWorkingOrder = initialSawWorking || current.remoteId !== null || !isZero(current.filledQty);
    let consecutiveNotFound = 0;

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
              const rejected: ApyxHedgeRecord = {
                ...current,
                status: 'rejected',
                ackAt: this.now(),
                error: '满请求有效期连续查无且后置账户空仓/净仓核对一致，确认未创建',
              };
              this.store.updateHedge(rejected);
              return { settled: true, hedge: rejected, reason: null };
            }
            return { settled: false, hedge: current, reason: verify.reason };
          }
          continue;
        }

        // 查到委托回报
        consecutiveNotFound = 0;
        const filled = report.filledQuantity;
        const avg = report.averagePrice;
        const feeUsd = !isZero(filled) && avg ? estimatedStrcFeeUsd(mul(filled, avg)) : 0;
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
        return { settled: true, hedge: finalSaved.hedge, reason: null };
      } catch (error) {
        // L093：读失败必须清零连续空读计数
        consecutiveNotFound = 0;
        this.log(`核查未知对冲单 ${current.clientOrderId} 读失败：${sanitizeExecError(error)}`);
      }
    }

    return {
      settled: false,
      hedge: current,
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
    const key = hedgeAccountKey(this.binding);
    const otherUnsettled = this.store.listUnsettledHedges().filter(h => h.clientOrderId !== clientOrderId && h.mode === 'live'
      && (!h.binanceAccountKey || h.binanceAccountKey === key));
    if (otherUnsettled.length > 0) {
      return { confirmedUncreated: false, reason: `存在其他未结 STRC 对冲单（${otherUnsettled[0]!.clientOrderId}），拒绝按账户净仓推定未创建` };
    }
    const allActive = this.store.listActivePositions('live');
    if (allActive.some(p => !p.binanceAccountKey)) {
      return { confirmedUncreated: false, reason: '仍有原 Binance 账户不明的持仓，无法核清净仓归属' };
    }
    const activePositions = allActive.filter(p => p.binanceAccountKey === key);
    if (activePositions.some(p => p.id !== positionId && p.status === 'attention')) {
      return { confirmedUncreated: false, reason: '存在其他待人工核对的 STRC 持仓，拒绝按账户净仓推定未创建' };
    }

    let snap;
    try {
      snap = await this.readBoundAccount(signal);
    } catch (error) {
      return { confirmedUncreated: false, reason: `后置账户核对读取失败：${sanitizeExecError(error)}` };
    }
    const openForSym = snap.openOrders.filter(o => o.symbol === APYX_HEDGE_SYMBOL);
    if (openForSym.length > 0) {
      return { confirmedUncreated: false, reason: `Binance 账户仍有 ${openForSym.length} 笔 STRCUSDT 活动挂单，拒绝判未创建` };
    }
    const issue = this.netPositionIssue(snap);
    return { confirmedUncreated: issue === null, reason: issue };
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
