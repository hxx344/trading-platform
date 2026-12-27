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
  computeStrcHedgeQtyForAsset,
  estimatedStrcFeeUsd,
  evaluateStrcFundingGate,
  hedgeAccountKey,
  isPositionApxCleared,
  priceAtOffsetBps,
  sanitizeExecError,
  type ApyxBaseAsset,
  type ApyxExecConfig,
  type ApyxHedgeRecord,
  type ApyxHedgeRole,
  type ApyxPositionRecord,
} from './exec-types.ts';
import type { StrcVenueQuote } from './model.ts';
import {
  ApyxPeerOrderPendingError,
  computeSafeCloseShortCap,
  currentStrcSnapshot,
  unattributedCloseOrderIssue,
  type ApyxL205Coordinator,
  type ApyxL205KnownOrder,
  type ApyxL205ParticipantLedger,
} from './l205-coordinator.ts';

const RULES_TTL_MS = 60_000;
const MAX_HEDGE_ATTEMPTS = 3;
const MAX_UNWIND_ATTEMPTS = 5;
const LARGE_HEDGE_SLICE_NOTIONAL_USD = 10_000;
const GTX_MAKER_WAIT_MS = 2_500;
export const UNSETTLED_HEDGE_RECHECK_MS = 30_000;
const MIN_AVAILABLE_MARGIN_RATIO = 0.25;
const MAX_MAINT_MARGIN_RATIO = 0.70;
const MIN_LIQUIDATION_DISTANCE_PCT = 15;
export const APYX_FINAL_UNWIND_DEFAULT_MAX_SPREAD_BPS = 500;
export const APYX_FINAL_UNWIND_HARD_MAX_SPREAD_BPS = 1_000;

class BoundAccountMismatchError extends Error {}

interface UnwindGap {
  numerator: bigint;
  denominator: bigint;
}

function unwindAtStep(gap: UnwindGap, step: string): string {
  const tick = units(step);
  return fromUnits(gap.numerator / (gap.denominator * tick) * tick);
}

function reservedUnwindQty(pos: ApyxPositionRecord, unsettled: ApyxHedgeRecord[], excludeClientOrderId?: string): bigint {
  let reserved = 0n;
  for (const rec of unsettled) {
    if (rec.positionId !== pos.id || rec.clientOrderId === excludeClientOrderId) continue;
    if (rec.mode !== pos.mode || rec.role !== 'unwind' || rec.side !== 'buy' || !rec.reduceOnly || rec.symbol !== APYX_HEDGE_SYMBOL
      || rec.binanceAccountKey !== pos.binanceAccountKey) {
      throw new Error('持仓有方向或原账户尚待核对的在途 STRC 委托');
    }
    const quantity = units(rec.qty);
    const filled = units(rec.filledQty);
    if (quantity <= 0n || filled < 0n || quantity < filled) throw new Error('在途 STRC 平空单的委托量或已成交量异常，须人工核对');
    // 已记账的累计成交已从仓位净空中扣除，仍可在交易所成交的部分同时占用本地目标与远端可平额度。
    reserved += quantity - (rec.avgPrice ? filled : 0n);
  }
  return reserved;
}

export interface ApyxOrderBookDepth {
  bids: readonly (readonly [string, string])[];
  asks: readonly (readonly [string, string])[];
}

export interface ApyxOpenGateContext {
  venues?: readonly Pick<StrcVenueQuote, 'venue' | 'fundingAnnualized' | 'fundingUpdatedAt' | 'updatedAt'>[] | null;
  fundingAnnualized?: number | null;
  primaryVenue?: string | null;
  fundingAtMs?: number | null;
  strcSampleFresh?: boolean;
  strcSamplePrice?: number | null;
  liveAnchorCr?: number | null;
}

export interface ApyxHedgerDeps {
  store: ApyxExecStore;
  binance?: VenueConnector;
  binanceBinding?: AccountBinding;
  l205Coordinator?: ApyxL205Coordinator;
  getStrcVenues?: () => readonly StrcVenueQuote[] | null | undefined;
  getFundingAnnualized?: () => number | null;
  getPrimaryFundingVenue?: () => string | null;
  getFundingUpdatedAtMs?: () => number | null;
  /** 可选：读取 STRC 永续行情样本新鲜度与参考价（开仓门禁缺失/陈旧一律 fail-closed）。 */
  getStrcSample?: () => { fresh: boolean; price: number | null } | null;
  /** 可选：读取实时保守定价锚（开仓门禁缺失/无效一律 fail-closed）。 */
  getLiveAnchorCr?: () => number | null;
  /** 可选：减险平空第 5 轮应急市价点差保护上限（bps，默认 500，硬顶 1000）。 */
  finalUnwindMaxSpreadBps?: number;
  fetchDepth?: (symbol: string, limit: number, signal: AbortSignal) => Promise<ApyxOrderBookDepth | null>;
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
  adlDetected?: boolean;
  adlDeficit?: string;
}

export interface ApyxUnwindOptions {
  manualClose?: boolean;
  /** 非紧急平空优先 2–3s BBO GTX Maker（仅当连接器支持 postOnly 时生效）。 */
  preferMaker?: boolean;
  /** 红线 #2：2 确认快轨预平空时传入待终局的卖单 apxUSD 原始数量（不改写 pos.apxSoldRaw）。 */
  provisionalSoldApxRaw?: bigint;
  /** 红线 #2 (d)：>2 块重组否定成交后自动 reduceOnly 平清预对冲空单。 */
  reorgUnwind?: boolean;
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
  private readonly l205Coordinator?: ApyxL205Coordinator;
  private readonly getStrcVenues?: () => readonly StrcVenueQuote[] | null | undefined;
  private readonly getFundingAnnualized?: () => number | null;
  private readonly getPrimaryFundingVenue?: () => string | null;
  private readonly getFundingUpdatedAtMs?: () => number | null;
  private readonly getStrcSample?: () => { fresh: boolean; price: number | null } | null;
  private readonly getLiveAnchorCr?: () => number | null;
  private readonly finalUnwindMaxSpreadBps?: number;
  private readonly fetchDepth?: (symbol: string, limit: number, signal: AbortSignal) => Promise<ApyxOrderBookDepth | null>;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly onAlert?: (category: 'apyx-fault' | 'apyx-progress', text: string) => void;
  private readonly onHaltNeeded?: (reason: string) => void;
  private readonly log: (line: string) => void;

  private queueTail: Promise<unknown> = Promise.resolve();
  private inflightCount = 0;
  private queueVersion = 0;
  private cachedRules: ApyxStrcRulesView | null = null;
  private readonly peerRetryAfter = new Map<string, number>();
  private lastQuote: { bid: string; ask: string; spreadBps: number; receivedAt: number } | null = null;

  constructor(deps: ApyxHedgerDeps) {
    this.store = deps.store;
    this.binance = deps.binance;
    this.binding = deps.binanceBinding;
    this.l205Coordinator = deps.l205Coordinator;
    this.getStrcVenues = deps.getStrcVenues;
    this.getFundingAnnualized = deps.getFundingAnnualized;
    this.getPrimaryFundingVenue = deps.getPrimaryFundingVenue;
    this.getFundingUpdatedAtMs = deps.getFundingUpdatedAtMs;
    this.getStrcSample = deps.getStrcSample;
    this.getLiveAnchorCr = deps.getLiveAnchorCr;
    this.finalUnwindMaxSpreadBps = deps.finalUnwindMaxSpreadBps !== undefined
      && Number.isFinite(deps.finalUnwindMaxSpreadBps)
      && deps.finalUnwindMaxSpreadBps > 0
      ? Math.min(APYX_FINAL_UNWIND_HARD_MAX_SPREAD_BPS, Math.round(deps.finalUnwindMaxSpreadBps))
      : undefined;
    this.fetchDepth = deps.fetchDepth;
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

  positionExecutionIssue(
    pos: ApyxPositionRecord,
    options: { allowProvisionalHedge?: boolean; allowProvisionalSellUnwind?: boolean; allowReorgUnwind?: boolean } = {},
  ): { code: 'position_fill_pending' | 'position_buy_unverified' | 'position_account_mismatch'; reason: string } | null {
    const account = this.accountIssue(pos);
    if (options.allowProvisionalHedge && (pos.status === 'provisional_hedging' || pos.status === 'provisional_hedged')) {
      if (this.store.hasProvisionalBuyFill(pos)) {
        return account ? { code: 'position_account_mismatch', reason: account } : null;
      }
    }
    if (options.allowProvisionalSellUnwind && (pos.status === 'hedged' || pos.status === 'unwinding')) {
      if (this.store.hasVerifiedBuyWithProvisionalSell(pos)) {
        return account ? { code: 'position_account_mismatch', reason: account } : null;
      }
    }
    if (options.allowReorgUnwind && this.store.hasProvisionalReorgUnwind(pos)) {
      return account ? { code: 'position_account_mismatch', reason: account } : null;
    }
    const state = this.store.positionFillState(pos);
    if (state === 'pending') return { code: 'position_fill_pending', reason: '该仓位的 CoW 实际收付仍待最终链核实，请稍后重试' };
    if (state === 'missing') return { code: 'position_buy_unverified', reason: ['缺少已核对实际收付的唯一原 CoW 买单', account].filter(Boolean).join('，') };
    return account ? { code: 'position_account_mismatch', reason: account } : null;
  }

  /** 构建本模块（cow）在指定 Binance accountKey 下的本地子账本快照（供共享 L205 协调器合并校验）。 */
  readLocalSubLedger(targetAccountKey: string, positions = this.store.listActivePositions('live')): ApyxL205ParticipantLedger {
    let ownNetShort = '0';
    let hasUnknownBinding = false;
    let hasAttention = false;
    let ledgerError: string | null = null;
    let activeOnAccount = false;

    for (const pos of positions) {
      if (!pos.binanceAccountKey) {
        hasUnknownBinding = true;
        continue;
      }
      if (pos.binanceAccountKey !== targetAccountKey) continue;
      activeOnAccount = true;
      if (pos.status === 'attention') hasAttention = true;
      const net = sub(pos.hedgedStrcQty, pos.unwoundStrcQty);
      if (cmp(net, '0') < 0) {
        ledgerError = '本地 STRC 平空累计超过开空，须人工核对';
      } else {
        ownNetShort = add(ownNetShort, net);
      }
    }

    const unsettledOrders: ApyxL205KnownOrder[] = [];
    for (const h of this.store.listUnsettledHedges()) {
      if (h.mode !== 'live') continue;
      if (!h.binanceAccountKey) {
        hasUnknownBinding = true;
        continue;
      }
      if (h.binanceAccountKey !== targetAccountKey) continue;
      activeOnAccount = true;
      unsettledOrders.push({ clientOrderId: h.clientOrderId, remoteId: h.remoteId });
    }

    return {
      hasUnknownBinding,
      hasAttention,
      ownNetShort,
      ledgerError,
      unsettledOrders,
      inFlightCount: this.inflightCount,
      activeOnAccount,
    };
  }

  /** 在真实私有查询/下单前确定凭据所属 UID；配置内的账户名称不足以证明实际身份。 */
  async readBoundAccount(signal: AbortSignal) {
    if (!this.binding || !this.binance) throw new Error('未配置 Binance 执行账户');
    const account = await this.binance.account(this.binding, [APYX_HEDGE_SYMBOL], { signal });
    if (account.venue !== 'binance' || account.accountId !== this.binding.accountId) {
      throw new BoundAccountMismatchError('Binance 返回的真实账户与原绑定不一致');
    }
    const key = hedgeAccountKey(this.binding)!;
    for (const order of account.openOrders) {
      if (order.symbol === APYX_HEDGE_SYMBOL && order.clientOrderId && order.remoteId) {
        this.store.rememberHedgeRemoteId(order.clientOrderId, key, order.remoteId);
      }
    }
    this.l205Coordinator?.rememberAccountOpenOrders(key, account.openOrders, 'cow');
    return account;
  }

  private rejectedWithoutAcceptance(error: unknown, clientOrderId: string): boolean {
    if (!(error instanceof VenueError) || (error.kind !== 'rejected' && error.kind !== 'not-sent')) return false;
    const original = this.store.getHedge(clientOrderId);
    return original !== null && original.remoteId === null && isZero(original.filledQty);
  }

  private markHedgeUnknown(clientOrderId: string, error: string): ApyxHedgeRecord {
    const original = this.store.getHedge(clientOrderId);
    if (!original) throw new Error('找不到已发送的原 STRC 委托');
    const unknown = { ...original, status: 'unknown' as const, ackAt: this.now(), error };
    this.store.updateHedge(unknown);
    return unknown;
  }

  /** 检查开仓/扩仓前的资金费率、STRC 样本与实时锚门禁（取 min(|f_binance|, |f_hyperliquid|) <= 200% 放行，双所皆缺失 fail-closed，绝不阻断减险平空）。 */
  checkFundingGate(context?: ApyxOpenGateContext): { ok: boolean; fundingAnnualized: number | null; reason: string | null } {
    const venues = context && 'venues' in context
      ? (context.venues ?? null)
      : (context && 'fundingAnnualized' in context ? null : (this.getStrcVenues?.() ?? null));
    const fundingInput = context && 'fundingAnnualized' in context
      ? (context.fundingAnnualized ?? null)
      : (this.getFundingAnnualized?.() ?? null);
    const primaryVenue = context && 'primaryVenue' in context
      ? (context.primaryVenue ?? null)
      : (this.getPrimaryFundingVenue?.() ?? null);
    const fundingAtMs = context && 'fundingAtMs' in context
      ? (context.fundingAtMs ?? null)
      : (context && 'fundingAnnualized' in context ? null : (this.getFundingUpdatedAtMs?.() ?? null));
    const gate = evaluateStrcFundingGate({
      venues,
      fundingAnnualized: fundingInput,
      primaryVenue,
      fundingAtMs,
      nowMs: this.now(),
    });
    if (!gate.ok) {
      return {
        ok: false,
        fundingAnnualized: gate.fundingAnnualized,
        reason: gate.reason,
      };
    }
    const funding = gate.fundingAnnualized!;

    const hasStrcContext = context !== undefined && ('strcSampleFresh' in context || 'strcSamplePrice' in context);
    if (hasStrcContext || this.getStrcSample) {
      const sample = hasStrcContext
        ? {
          fresh: 'strcSampleFresh' in context! ? context!.strcSampleFresh === true : true,
          price: 'strcSamplePrice' in context! ? (context!.strcSamplePrice ?? null) : undefined,
        }
        : this.getStrcSample!();
      if (!sample || !sample.fresh) {
        return {
          ok: false,
          fundingAnnualized: funding,
          reason: '缺少新鲜的 STRC 永续行情样本（fail-closed），暂停新开空仓',
        };
      }
      if (sample.price !== undefined && (sample.price === null || !Number.isFinite(sample.price) || sample.price <= 0)) {
        return {
          ok: false,
          fundingAnnualized: funding,
          reason: '缺少有效的 STRC 永续价格样本（fail-closed），暂停新开空仓',
        };
      }
    }

    const hasAnchorContext = context !== undefined && 'liveAnchorCr' in context;
    if (hasAnchorContext || this.getLiveAnchorCr) {
      const anchor = hasAnchorContext ? (context!.liveAnchorCr ?? null) : this.getLiveAnchorCr!();
      if (anchor === null || !Number.isFinite(anchor) || anchor <= 0) {
        return {
          ok: false,
          fundingAnnualized: funding,
          reason: '缺少有效的实时保守定价锚（fail-closed），暂停新开空仓',
        };
      }
    }

    return { ok: true, fundingAnnualized: funding, reason: null };
  }

  /** P1-13：开空前校验 Binance 可用保证金、维持保证金率与 STRC 空仓强平距离（仅当连接器提供对应只读方法时执行）。 */
  async checkOpenMarginPreflight(notionalUsd: number, signal: AbortSignal): Promise<{ ok: boolean; reason: string | null }> {
    if (!this.binance || !this.binding) return { ok: false, reason: '未配置 Binance 执行账户' };
    if (typeof this.binance.accountBalance === 'function') {
      const bal = await this.binance.accountBalance(this.binding, { signal });
      if (!bal || bal.venue !== 'binance' || bal.accountId !== this.binding.accountId) {
        return { ok: false, reason: 'Binance 保证金快照账户身份与原绑定不一致' };
      }
      const rawAvailable = bal.available !== null && bal.available !== undefined && bal.available !== ''
        ? bal.available
        : (bal.usdt?.available !== null && bal.usdt?.available !== undefined && bal.usdt?.available !== '' ? bal.usdt.available : null);
      const available = rawAvailable !== null ? Number(rawAvailable) : null;
      const rawMarginBalance = (bal as { marginBalance?: string | null }).marginBalance ?? bal.equity;
      const equity = rawMarginBalance !== null && rawMarginBalance !== undefined && rawMarginBalance !== ''
        ? Number(rawMarginBalance)
        : null;
      const maintMargin = bal.maintMargin !== null && bal.maintMargin !== undefined && bal.maintMargin !== ''
        ? Number(bal.maintMargin)
        : null;
      if (available === null || !Number.isFinite(available) || available < 0) {
        return {
          ok: false,
          reason: 'Binance 保证金快照缺少有效可用保证金字段（available），按 fail-closed 暂停新开仓',
        };
      }
      if (
        maintMargin === null || !Number.isFinite(maintMargin) || maintMargin < 0
        || equity === null || !Number.isFinite(equity) || equity <= 0
      ) {
        return {
          ok: false,
          reason: 'Binance 保证金快照缺少有效维持保证金或保证金余额字段（maintMargin/marginBalance），按 fail-closed 暂停新开仓',
        };
      }
      if (notionalUsd > 0) {
        const required = notionalUsd * MIN_AVAILABLE_MARGIN_RATIO;
        if (available < required) {
          return {
            ok: false,
            reason: `Binance 账户可用保证金（$${available.toFixed(1)}）低于本次 STRC 对冲安全门槛 $${required.toFixed(1)}（名义 $${notionalUsd.toFixed(0)}）`,
          };
        }
      }
      const mmRatio = maintMargin / equity;
      if (mmRatio >= MAX_MAINT_MARGIN_RATIO) {
        return {
          ok: false,
          reason: `Binance 账户维持保证金率偏高（${(mmRatio * 100).toFixed(1)}% >= ${(MAX_MAINT_MARGIN_RATIO * 100).toFixed(0)}%），存在连环强平风险`,
        };
      }
    }
    if (typeof this.binance.nativePositions === 'function') {
      const posSnap = await this.binance.nativePositions(this.binding, { symbols: [APYX_HEDGE_SYMBOL], signal });
      if (posSnap.venue !== 'binance' || posSnap.accountId !== this.binding.accountId) {
        return { ok: false, reason: 'Binance 持仓快照账户身份与原绑定不一致' };
      }
      for (const row of posSnap.positions) {
        if (row.symbol.toUpperCase() !== APYX_HEDGE_SYMBOL || row.side !== 'short' || isZero(row.quantity)) continue;
        const liq = row.liquidationPrice ? Number(row.liquidationPrice) : null;
        const mark = row.markPrice ? Number(row.markPrice) : null;
        if (liq !== null && mark !== null && Number.isFinite(liq) && Number.isFinite(mark) && liq > 0 && mark > 0) {
          const distPct = ((liq - mark) / mark) * 100;
          if (distPct < MIN_LIQUIDATION_DISTANCE_PCT) {
            return {
              ok: false,
              reason: `Binance STRCUSDT 空仓强平距离仅 ${distPct.toFixed(1)}%（强平价 $${liq.toFixed(2)} vs 标记价 $${mark.toFixed(2)}），低于 ${MIN_LIQUIDATION_DISTANCE_PCT}% 安全线`,
            };
          }
        }
      }
    }
    return { ok: true, reason: null };
  }

  netPositionIssue(account: AccountSnapshot, positions = this.store.listActivePositions('live')): string | null {
    const key = hedgeAccountKey(this.binding);
    if (this.l205Coordinator && key) {
      const check = this.l205Coordinator.evaluateAccountSnapshot({
        engineId: 'cow',
        accountKey: key,
        snapshot: account,
        allowOwnUnsettledOrders: true,
        blockOnPeerUnsettled: false,
        selfLedgerFallback: this.readLocalSubLedger(key, positions),
      });
      if (check.driftKind === 'external_long' || check.driftKind === 'external_short' || check.driftKind === 'adl_deficit' || check.driftKind === 'participant_issue') {
        return check.reason;
      }
      return null;
    }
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

  private verifyBeforeSend(
    positionId: string,
    role: ApyxHedgeRole,
    account: AccountSnapshot,
    notify: boolean,
    excludeClientOrderId?: string,
  ): { adlDetected: boolean; adlDeficit: string; maxCloseableRemoteShort: string } {
    const key = hedgeAccountKey(this.binding);
    const pending = this.store.listUnsettledHedges().filter(h => h.mode === 'live' && h.clientOrderId !== excludeClientOrderId
      && (!h.binanceAccountKey || h.binanceAccountKey === key));
    const blocking = pending.filter(h => !h.binanceAccountKey || h.positionId !== positionId || role !== 'unwind' || h.role !== 'unwind');
    if (key && blocking.length && blocking.every(h => {
      const origin = this.store.getPosition(h.positionId);
      return h.positionId !== positionId && h.binanceAccountKey === key && origin?.binanceAccountKey === key && origin.mode === 'live'
        && origin.status !== 'closed' && h.symbol === APYX_HEDGE_SYMBOL && h.reduceOnly === (h.role === 'unwind') && h.side === (h.reduceOnly ? 'buy' : 'sell');
    })) {
      throw new ApyxPeerOrderPendingError('同账户其他持仓仍有已登记的 STRC 原单待核');
    }
    if (blocking.length) {
      throw new Error('同账户还有未核清的 STRC 委托，无法确定可下单数量');
    }
    const targetPos = this.store.getPosition(positionId);
    const thisPosNet = targetPos && targetPos.binanceAccountKey === key
      ? (() => {
        const n = sub(targetPos.hedgedStrcQty, targetPos.unwoundStrcQty);
        return cmp(n, '0') > 0 ? n : '0';
      })()
      : '0';
    const reserved = role === 'unwind' && targetPos ? reservedUnwindQty(targetPos, pending) : 0n;
    const available = (cap: string): string => {
      const left = units(cap) - reserved;
      return left > 0n ? fromUnits(left) : '0';
    };

    if (this.l205Coordinator && key) {
      const check = this.l205Coordinator.evaluateAccountSnapshot({
        engineId: 'cow',
        accountKey: key,
        snapshot: account,
        allowOwnUnsettledOrders: true,
        allowedSelfOrders: pending.map(h => ({ clientOrderId: h.clientOrderId, remoteId: h.remoteId })),
        excludeClientOrderId,
        blockOnPeerUnsettled: true,
        allowAdlForUnwind: role === 'unwind',
        allowExternalDriftForUnwind: role === 'unwind',
        targetPositionNetShort: role === 'unwind' ? thisPosNet : undefined,
        selfLedgerFallback: this.readLocalSubLedger(key),
      });
      if (check.status !== 'ok') {
        if (check.driftKind === 'peer_unsettled') throw new ApyxPeerOrderPendingError(check.reason ?? '同账户其他引擎的 STRC 原单待核');
        throw new Error(check.reason ?? '共享 L205 子账本核验未通过');
      }
      const maxCloseableRemoteShort = available(check.maxCloseableRemoteShort);
      const hasAdl = check.driftKind === 'adl_deficit' || !isZero(check.adlDeficit);
      const hasExternalDrift = check.driftKind === 'external_short'
        || check.driftKind === 'unattributed_orders'
        || !isZero(check.excessShort)
        || check.unattributedOpenOrders.length > 0;
      if (role === 'unwind' && hasAdl) {
        // 多仓安全红线（P0 #1）：统一经协调器扣减 otherOwnNetShort，绝不占用兄弟引擎或他仓对冲空仓
        if (isZero(check.maxCloseableRemoteShort)) {
          throw new Error(
            `Binance 账户 ${APYX_HEDGE_SYMBOL} 空仓（${check.remoteShort}）与本模块账本（${check.totalOwnNetShort}）不一致，剩余空仓须保留给其他活跃仓位（${check.otherOwnNetShort}），禁止占用他仓平空`,
          );
        }
        const msg = check.reason ?? `检测到 Binance STRCUSDT 空仓 ADL 漂移（少 ${check.adlDeficit}）`;
        if (notify) {
          this.log(msg);
          this.onAlert?.('apyx-fault', `【Apyx STRC ADL 漂移告警】${msg}，预留原单后可再平 ${maxCloseableRemoteShort} STRC`);
        }
        return { adlDetected: true, adlDeficit: check.adlDeficit, maxCloseableRemoteShort };
      }
      if (role === 'unwind' && hasExternalDrift) {
        const msg = check.reason ?? `Binance 账户 ${APYX_HEDGE_SYMBOL} 存在外部空仓或无法归属挂单`;
        if (notify) {
          this.log(`减险通道放行平空（仅限本仓归属上限 ${maxCloseableRemoteShort}）：${msg}`);
          this.onAlert?.('apyx-fault', `【Apyx STRC 减险平空告警】${msg}；预留原单后可再平 ${maxCloseableRemoteShort} STRC`);
        }
      }
      return { adlDetected: false, adlDeficit: '0', maxCloseableRemoteShort };
    }

    // 独立无 coordinator 兜底路径（同样复用统一 computeSafeCloseShortCap 与 L084/L205 减险不阻塞语义）
    let local = '0';
    for (const pos of this.store.listActivePositions('live')) {
      if (!pos.binanceAccountKey) throw new Error('仍有原 Binance 账户不明的持仓，无法核清净仓归属');
      if (pos.binanceAccountKey !== key) continue;
      const net = sub(pos.hedgedStrcQty, pos.unwoundStrcQty);
      if (cmp(net, '0') < 0) throw new Error('本地 STRC 平空累计超过开空，须人工核对');
      local = add(local, net);
    }
    let remote = '0';
    for (const row of account.positions) {
      if (row.symbol !== APYX_HEDGE_SYMBOL) continue;
      if (row.side === 'long' && !isZero(row.quantity)) throw new Error(`Binance 账户存在外部 ${APYX_HEDGE_SYMBOL} 多头 ${row.quantity}`);
      if (row.side === 'short') remote = add(remote, row.quantity);
    }
    const unattributed = account.openOrders.filter(o => o.symbol === APYX_HEDGE_SYMBOL && !pending.some(h =>
      o.clientOrderId === h.clientOrderId && (h.remoteId === null || h.remoteId === o.remoteId)));
    const cap = computeSafeCloseShortCap({
      remoteShort: remote,
      totalOwnNetShort: local,
      selfEngineNetShort: local,
      targetPositionNetShort: role === 'unwind' ? thisPosNet : undefined,
    });
    const diff = cmp(remote, local);
    const maxCloseableRemoteShort = available(cap.maxCloseableShort);
    if (role !== 'unwind') {
      if (unattributed.length > 0) {
        throw new Error('原 Binance 账户存在无法归属的 STRC 挂单，须人工核对');
      }
      if (diff !== 0) {
        throw new Error(`Binance 账户 ${APYX_HEDGE_SYMBOL} 空仓（${remote}）与本模块账本（${local}）不一致`);
      }
      return { adlDetected: false, adlDeficit: '0', maxCloseableRemoteShort };
    }
    const orderIssue = unattributedCloseOrderIssue(cap.otherOwnNetShort, unattributed.length);
    if (orderIssue) throw new Error(orderIssue);
    if (diff < 0) {
      const deficit = sub(local, remote);
      if (isZero(cap.maxCloseableShort)) {
        throw new Error(
          `Binance 账户 ${APYX_HEDGE_SYMBOL} 空仓（${remote}）与本模块账本（${local}）不一致，剩余空仓须保留给其他活跃仓位（${cap.otherOwnNetShort}），禁止占用他仓平空`,
        );
      }
      const extraNote = unattributed.length > 0 ? `（且存在 ${unattributed.length} 笔无法归属挂单）` : '';
      const msg = `Binance 账户 ${APYX_HEDGE_SYMBOL} 空仓（${remote}）低于本模块账本（${local}）少 ${deficit}（疑似 ADL 减仓或外部平仓）${extraNote}`;
      if (notify) {
        this.log(msg);
        this.onAlert?.('apyx-fault', `【Apyx STRC ADL 漂移告警】${msg}，预留原单后可再平 ${maxCloseableRemoteShort} STRC`);
      }
      return { adlDetected: true, adlDeficit: deficit, maxCloseableRemoteShort };
    }
    if (notify && (diff > 0 || unattributed.length > 0)) {
      const parts: string[] = [];
      if (diff > 0) parts.push(`空仓（${remote}）超出本模块账本（${local}）共 ${sub(remote, local)}`);
      if (unattributed.length > 0) parts.push(`存在 ${unattributed.length} 笔无法归属的 ${APYX_HEDGE_SYMBOL} 挂单`);
      const msg = `Binance 账户 ${APYX_HEDGE_SYMBOL} ${parts.join('，且')}`;
      this.log(`减险通道放行平空（仅限本仓归属上限 ${maxCloseableRemoteShort}）：${msg}`);
      this.onAlert?.('apyx-fault', `【Apyx STRC 减险平空告警】${msg}；预留原单后可再平 ${maxCloseableRemoteShort} STRC`);
    }
    return { adlDetected: false, adlDeficit: '0', maxCloseableRemoteShort };
  }

  private unwindGap(pos: ApyxPositionRecord, manual: boolean, provisionalSoldApxRaw = 0n, excludeClientOrderId?: string): UnwindGap {
    const hedged = units(pos.hedgedStrcQty);
    const total = BigInt(pos.apxQtyRaw);
    const rawSold = BigInt(pos.apxSoldRaw) + provisionalSoldApxRaw;
    const sold = rawSold > total ? total : rawSold;
    const fullClose = manual || sold >= total || (total > 0n && sold * 1000n >= total * 995n);
    const denominator = fullClose ? 1n : total;
    const targetNumerator = fullClose ? hedged : hedged * sold;
    const reserved = reservedUnwindQty(pos, this.store.listUnsettledHedges(), excludeClientOrderId);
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
    const key = hedgeAccountKey(this.binding);
    const run = async (): Promise<T> => {
      this.inflightCount++;
      try {
        if (this.l205Coordinator && key) {
          return await this.l205Coordinator.enqueueHedge(key, 'cow', fn);
        }
        return await fn();
      } finally {
        this.inflightCount--;
        this.queueVersion++;
      }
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
    if (!currentStrcSnapshot(quote.receivedAt, t, maxAgeMs)) {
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
    baseAsset?: ApyxBaseAsset;
    apyVaultRate?: number | null;
  }): { ok: boolean; qty: string; notionalUsd: number; reason: string | null } {
    if (!Number.isFinite(params.anchorCr) || params.anchorCr <= 0) {
      return { ok: false, qty: '0', notionalUsd: 0, reason: '缺少有效的实时定价锚（fail-closed），无法核算对冲量' };
    }
    const baseAsset = params.baseAsset ?? 'apxUSD';
    if (baseAsset === 'apyUSD' && (!params.apyVaultRate || !Number.isFinite(params.apyVaultRate) || params.apyVaultRate <= 0)) {
      return { ok: false, qty: '0', notionalUsd: 0, reason: '缺少有效的 apyUSD 兑换率 apyVaultRate（fail-closed），无法核算对冲量' };
    }
    const refPriceNum = Number(params.strcRefPrice);
    if (!params.strcRefPrice || !Number.isFinite(refPriceNum) || refPriceNum <= 0) {
      return { ok: false, qty: '0', notionalUsd: 0, reason: '缺少有效的 STRC 参考价（fail-closed），无法核算对冲量' };
    }
    if (!Number.isFinite(params.amountUsdc) || params.amountUsdc <= 0 || !Number.isFinite(params.limitPriceUsd) || params.limitPriceUsd <= 0) {
      return { ok: false, qty: '0', notionalUsd: 0, reason: '挂单金额或限价无效（fail-closed），无法核算对冲量' };
    }
    const estBaseRaw = BigInt(Math.round((params.amountUsdc / params.limitPriceUsd) * 1e6)) * 10n ** 12n;
    const { qty, targetNotionalUsd } = computeStrcHedgeQtyForAsset({
      baseAsset,
      filledQtyRaw: estBaseRaw,
      anchorCr: params.anchorCr,
      apyVaultRate: params.apyVaultRate ?? null,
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

  /** 对冲某个新成交或补增的 apxUSD 持仓（开空 STRCUSDT，支持红线 #2 2确认快轨预对冲）。 */
  hedgePosition(positionId: string, config: ApyxExecConfig, signal: AbortSignal, options: { provisional?: boolean } = {}): Promise<ApyxHedgeOutcome> {
    return this.enqueue(() => this.runLeg({ positionId, role: 'hedge', config, signal, allowProvisionalHedge: options.provisional === true }));
  }

  /** 平清对应比例或全部的 STRCUSDT 空单（reduceOnly 买平，独立 5 轮减险通道 L084；支持非紧急 BBO GTX Maker 与 ADL 非死锁截断）。 */
  unwindShort(
    positionId: string,
    config: ApyxExecConfig,
    signal: AbortSignal,
    manualCloseOrOpts: boolean | ApyxUnwindOptions = false,
  ): Promise<ApyxHedgeOutcome> {
    const opts: ApyxUnwindOptions = typeof manualCloseOrOpts === 'boolean'
      ? { manualClose: manualCloseOrOpts }
      : manualCloseOrOpts;
    return this.enqueue(() => this.runLeg({
      positionId,
      role: 'unwind',
      config,
      signal,
      manualClose: opts.manualClose === true,
      preferMaker: opts.preferMaker === true,
      provisionalSoldApxRaw: opts.provisionalSoldApxRaw ?? 0n,
      reorgUnwind: opts.reorgUnwind === true,
    }));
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
          try {
            this.store.updateHedge({ ...hedge, status: 'canceled', ackAt: this.now(), error: '重启清理未结观察对冲' });
          } catch (dbErr) {
            this.handleDbWriteFailure(hedge.clientOrderId, '重启清理观察对冲', dbErr);
            attentionIds.push(hedge.positionId);
            continue;
          }
          settled++;
          continue;
        }
        const pos = this.store.positionForExecution(hedge.positionId);
        if (!pos) {
          try {
            this.store.updateHedge({ ...hedge, error: '关联仓位缺失，保留在途 Binance 委托待人工核对' });
          } catch (dbErr) {
            this.handleDbWriteFailure(hedge.clientOrderId, '重启标记缺仓委托', dbErr);
          }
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
          timeInForce: hedge.orderType === 'LIMIT_GTX' ? 'gtx' : 'ioc',
          reduceOnly: hedge.reduceOnly,
        };
        const res = await this.reconcileUnknownHedge(hedge, orderReq, pos.id, signal, true, hedge.remoteId !== null);
        if (signal.aborted) break;
        if (res.settled) {
          settled++;
        } else {
          const reason = res.reason ?? `重启核验 Binance 委托 ${hedge.clientOrderId} 未结清，需人工核对`;
          this.escalateAttention(pos.id, reason, res.awaitingOriginal);
          attentionIds.push(pos.id);
        }
      }
      return { checked: unsettled.length, settled, attentionIds };
    });
  }

  /** S5：大额对冲（>$10k）按 L5/L20 深度拆 3–5 切片，降低对较薄 STRCUSDT 盘口的扫单冲击。 */
  private async computeSlicePlan(
    desiredQty: string,
    side: 'buy' | 'sell',
    refPrice: string,
    rules: ApyxStrcRulesView,
    signal: AbortSignal,
  ): Promise<{ sliceCount: number; sliceQty: string }> {
    const notionalUsd = Number(desiredQty) * Number(refPrice);
    if (!Number.isFinite(notionalUsd) || notionalUsd <= LARGE_HEDGE_SLICE_NOTIONAL_USD) {
      return { sliceCount: 1, sliceQty: desiredQty };
    }
    const desiredUnits = units(desiredQty);
    const minUnits = units(rules.minQty);
    if (minUnits <= 0n || desiredUnits < minUnits * 3n) {
      return { sliceCount: 1, sliceQty: desiredQty };
    }
    let targetSlices = notionalUsd > 60_000 ? 5 : (notionalUsd > 25_000 ? 4 : 3);
    if (this.fetchDepth && !signal.aborted) {
      try {
        const depth = await this.fetchDepth(APYX_HEDGE_SYMBOL, 20, signal);
        if (depth) {
          const levels = (side === 'buy' ? depth.asks : depth.bids).slice(0, 5);
          let l5Qty = 0n;
          for (const lvl of levels) {
            try { l5Qty += units(lvl[1]); } catch { /* ignore bad level */ }
          }
          if (l5Qty > 0n) {
            const safeSlice = (l5Qty * 6n) / 10n;
            if (safeSlice >= minUnits && safeSlice < desiredUnits) {
              const needed = Number((desiredUnits + safeSlice - 1n) / safeSlice);
              targetSlices = Math.max(3, Math.min(5, needed));
            }
          }
        }
      } catch { /* fallback to notional-based 3..5 slices */ }
    }
    const maxFeasible = Number(desiredUnits / minUnits);
    const sliceCount = Math.max(1, Math.min(targetSlices, maxFeasible, 5));
    if (sliceCount <= 1) return { sliceCount: 1, sliceQty: desiredQty };
    const perSlice = floorToStep(fromUnits(desiredUnits / BigInt(sliceCount)), rules.qtyStep);
    if (isZero(perSlice) || cmp(perSlice, rules.minQty) < 0) {
      return { sliceCount: 1, sliceQty: desiredQty };
    }
    return { sliceCount, sliceQty: perSlice };
  }

  private async runLeg(params: {
    positionId: string;
    role: ApyxHedgeRole;
    config: ApyxExecConfig;
    signal: AbortSignal;
    manualClose?: boolean;
    preferMaker?: boolean;
    allowProvisionalHedge?: boolean;
    provisionalSoldApxRaw?: bigint;
    reorgUnwind?: boolean;
  }): Promise<ApyxHedgeOutcome> {
    const { positionId, role, config, signal } = params;
    const provisionalSoldApxRaw = params.provisionalSoldApxRaw ?? 0n;
    const canSend = (pos: ApyxPositionRecord | null): pos is ApyxPositionRecord =>
      pos !== null && (role === 'hedge'
        ? (pos.status === 'hedging' || (params.allowProvisionalHedge === true && pos.status === 'provisional_hedging'))
        : (pos.status === 'hedged'
          || pos.status === 'unwinding'
          || (pos.status === 'attention' && (params.manualClose === true || params.reorgUnwind === true))
          || ((pos.status === 'provisional_hedging' || pos.status === 'provisional_hedged') && params.reorgUnwind === true)));
    const blocked = '持仓状态已变化，请核对成交与 STRC 对冲';
    if (signal.aborted) {
      return { ok: false, filledQty: '0', avgPrice: null, remainingQty: '0', attentionReason: null };
    }
    let pos = this.store.positionForExecution(positionId);
    if (!canSend(pos)) {
      return { ok: false, filledQty: '0', avgPrice: null, remainingQty: '0', attentionReason: blocked };
    }

    const side: 'buy' | 'sell' = role === 'hedge' ? 'sell' : 'buy';
    const reduceOnly = role === 'unwind';
    const originalsSettled = () => !reduceOnly || !this.store.listUnsettledHedges().some(h => h.positionId === positionId);
    const fullUnwind = params.manualClose === true || params.reorgUnwind === true;
    const retryAt = this.peerRetryAfter.get(positionId);
    if (!fullUnwind && retryAt !== undefined && this.now() < retryAt) {
      return { ok: false, filledQty: '0', avgPrice: null, remainingQty: '0', attentionReason: '等待同账户其他持仓的原单核清后再核对目标数量' };
    }
    this.peerRetryAfter.delete(positionId);
    const evidenceOptions = {
      allowProvisionalHedge: params.allowProvisionalHedge === true,
      allowProvisionalSellUnwind: role === 'unwind' && provisionalSoldApxRaw > 0n,
      allowReorgUnwind: params.reorgUnwind === true,
    };
    const evidence = this.positionExecutionIssue(pos, evidenceOptions);
    if (evidence?.code === 'position_fill_pending') return { ok: false, filledQty: '0', avgPrice: null, remainingQty: '0', attentionReason: evidence.reason };
    const issue = evidence?.reason ?? (role === 'hedge' && this.store.listUnsettledHedges().some(h => h.positionId === positionId)
      ? '持仓仍有在途 STRC 委托，须先核清原单再续对冲' : null);
    const sellTotalOk = (current: ApyxPositionRecord) => !reduceOnly || current.mode !== 'live' || fullUnwind
      || (this.store.hasConfirmedSellTotal(current)
        && (provisionalSoldApxRaw === 0n || provisionalSoldApxRaw <= this.store.provisionalSoldApxRawForPosition(current)));
    if (issue || !sellTotalOk(pos)) {
      const reason = issue ?? '累计已卖 apxUSD 与原钱包的已认领卖单不一致，须人工核对';
      this.escalateAttention(positionId, reason);
      return { ok: false, filledQty: '0', avgPrice: null, remainingQty: '0', attentionReason: reason };
    }

    let gap: UnwindGap | null = null;
    if (reduceOnly) {
      try {
        gap = this.unwindGap(pos, fullUnwind, provisionalSoldApxRaw);
      } catch (error) {
        const reason = sanitizeExecError(error);
        this.escalateAttention(positionId, reason);
        return { ok: false, filledQty: '0', avgPrice: null, remainingQty: '0', attentionReason: reason };
      }
      if (gap.numerator <= 0n) return { ok: originalsSettled(), filledQty: '0', avgPrice: null, remainingQty: '0', attentionReason: null };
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
        const computed = computeStrcHedgeQtyForAsset({
          baseAsset: pos.baseAsset ?? 'apxUSD',
          filledQtyRaw: BigInt(pos.apxQtyRaw),
          anchorCr: pos.anchorCrAtEntry,
          apyVaultRate: pos.entryVaultRate ?? null,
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
    if (signal.aborted) {
      return { ok: false, filledQty: '0', avgPrice: null, remainingQty: '0', attentionReason: null };
    }

    let desiredQty = '0';
    if (gap) {
      desiredQty = unwindAtStep(gap, rules.qtyStep);
      if (isZero(desiredQty) || cmp(desiredQty, rules.minQty) < 0) {
        return { ok: originalsSettled(), filledQty: '0', avgPrice: null, remainingQty: desiredQty, attentionReason: null };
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
    if (signal.aborted) {
      return { ok: false, filledQty: '0', avgPrice: null, remainingQty: '0', attentionReason: null };
    }

    pos = this.store.getPosition(positionId);
    if (!canSend(pos)) return { ok: false, filledQty: '0', avgPrice: null, remainingQty: '0', attentionReason: blocked };
    if (role === 'hedge') {
      const computed = computeStrcHedgeQtyForAsset({
        baseAsset: pos.baseAsset ?? 'apxUSD',
        filledQtyRaw: BigInt(pos.apxQtyRaw),
        anchorCr: pos.anchorCrAtEntry,
        apyVaultRate: pos.entryVaultRate ?? null,
        hedgeRatio: pos.hedgeRatio,
        strcRefPrice: book.bid,
        qtyStep: rules.qtyStep,
      });
      const updatedTarget = cmp(computed.qty, pos.targetStrcQty) > 0 ? computed.qty : pos.targetStrcQty;
      if (updatedTarget !== pos.targetStrcQty) {
        try {
          this.store.updatePosition({ ...pos, targetStrcQty: updatedTarget, updatedAt: this.now() });
        } catch (dbErr) {
          const reason = this.handleDbWriteFailure(`pos:${positionId}`, `更新目标对冲量(${updatedTarget})`, dbErr);
          return { ok: false, filledQty: '0', avgPrice: null, remainingQty: '0', attentionReason: reason };
        }
      }
      const hedgeGap = sub(updatedTarget, pos.hedgedStrcQty);
      desiredQty = cmp(hedgeGap, '0') > 0 ? floorToStep(hedgeGap, rules.qtyStep) : '0';
      if (isZero(desiredQty) || cmp(desiredQty, rules.minQty) < 0) {
        if (isZero(pos.hedgedStrcQty)) {
          const reason = `折算 STRCUSDT 对冲量（${desiredQty}）低于最小下单量 ${rules.minQty}，仓位完全未对冲，已转人工核对并停机`;
          this.escalateAttention(positionId, reason);
          return { ok: false, filledQty: '0', avgPrice: null, remainingQty: desiredQty, attentionReason: reason };
        }
        return { ok: true, filledQty: '0', avgPrice: null, remainingQty: desiredQty, attentionReason: null };
      }

      // P1-13：开空前校验可用保证金与强平距离，防 -2019 拒单留裸多
      try {
        const marginCheck = await this.checkOpenMarginPreflight(Number(desiredQty) * Number(book.bid), signal);
        if (signal.aborted) {
          return { ok: false, filledQty: '0', avgPrice: null, remainingQty: desiredQty, attentionReason: null };
        }
        if (!marginCheck.ok) {
          const reason = marginCheck.reason ?? 'Binance 可用保证金或强平距离未通过预检';
          this.escalateAttention(positionId, reason);
          return { ok: false, filledQty: '0', avgPrice: null, remainingQty: desiredQty, attentionReason: reason };
        }
      } catch (error) {
        if (signal.aborted) {
          return { ok: false, filledQty: '0', avgPrice: null, remainingQty: desiredQty, attentionReason: null };
        }
        const reason = `Binance 保证金预检失败：${sanitizeExecError(error)}`;
        this.escalateAttention(positionId, reason);
        return { ok: false, filledQty: '0', avgPrice: null, remainingQty: desiredQty, attentionReason: reason };
      }
    }

    const maxAttempts = role === 'unwind' ? MAX_UNWIND_ATTEMPTS : MAX_HEDGE_ATTEMPTS;
    let remaining = desiredQty;
    let totalFilled = '0';
    let totalAvg: string | null = null;
    const waitForPeer = (error: unknown): ApyxHedgeOutcome | null => {
      if (!(error instanceof ApyxPeerOrderPendingError) || fullUnwind) return null;
      const latest = this.store.getPosition(positionId);
      if (!latest || !canSend(latest) || this.store.hasManualShortClose(latest)) return null;
      if (this.positionExecutionIssue(latest, evidenceOptions) !== null || !sellTotalOk(latest)
        || this.store.listUnsettledHedges().some(h => h.positionId === positionId)) return null;
      this.store.setMeta('strc_peer_wait:' + positionId, role);
      this.peerRetryAfter.set(positionId, this.now() + UNSETTLED_HEDGE_RECHECK_MS);
      return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: error.message };
    };
    let totalValue = 0n;
    let lastError: string | null = null;
    let adlDetected = false;
    let adlDeficit = '0';

    // 每次尝试使用新的 clientOrderId。只计该委托最后已落账的累计回报，含查证中断时的部分成交。
    const countOrder = (order: ApyxHedgeRecord) => {
      if (!order.avgPrice || isZero(order.filledQty)) return;
      totalValue += units(order.filledQty) * units(order.avgPrice);
      totalFilled = add(totalFilled, order.filledQty);
      const qty = units(totalFilled);
      totalAvg = fromUnits((totalValue + qty / 2n) / qty);
      const nextRem = sub(desiredQty, totalFilled);
      remaining = cmp(nextRem, '0') > 0 ? floorToStep(nextRem, rules.qtyStep) : '0';
    };

    const applyCloseShortCap = (maxRemoteShort: string): void => {
      const cap = floorToStep(maxRemoteShort, rules.qtyStep);
      if (cmp(cap, remaining) < 0) {
        desiredQty = add(totalFilled, cap);
        remaining = cap;
      }
    };

    // 连接器可能先读仓位模式、校时，才进入真正的发送边界。复用本轮账户快照，重新读取当前全部本地归属与原单余量。
    const persistBeforeSend = (rec: ApyxHedgeRecord, account: AccountSnapshot, persisted: boolean): void => {
      const current = this.store.getPosition(positionId);
      if (!canSend(current) || current.binanceAccountKey !== rec.binanceAccountKey) throw new Error(blocked);
      const execIssue = this.positionExecutionIssue(current, evidenceOptions);
      if (execIssue) throw new Error(execIssue.reason);
      if (!sellTotalOk(current)) throw new Error('累计卖出成交在发单前发生变化，须重新核对');
      const exclude = persisted ? rec.clientOrderId : undefined;
      const checked = this.verifyBeforeSend(positionId, role, account, false, exclude);
      const targetLeft = reduceOnly
        ? unwindAtStep(this.unwindGap(current, fullUnwind, provisionalSoldApxRaw, exclude), rules.qtyStep)
        : sub(current.targetStrcQty, current.hedgedStrcQty);
      if (cmp(rec.qty, targetLeft) > 0 || (reduceOnly && cmp(rec.qty, checked.maxCloseableRemoteShort) > 0)) {
        throw new Error('发单前本仓可执行的 STRC 数量已缩减，须按最新仓位和在途委托重新核对');
      }
      const now = this.now();
      const maxAgeMs = config.maxStrcStaleSec * 1000;
      if (!currentStrcSnapshot(book.receivedAt, now, maxAgeMs)) throw new Error('发单前 STRC 盘口已过期，须刷新后重试');
      if (!currentStrcSnapshot(account.receivedAt, now, maxAgeMs)) throw new Error('发单前 STRC 账户快照已过期，须重新核对');
      rec.sentAt = now;
      this.store.tx(() => {
        if (persisted) this.store.upsertHedgeInflight(rec);
        else this.store.insertHedge(rec);
        if (this.store.getMeta('strc_peer_wait:' + positionId)) this.store.setMeta('strc_peer_wait:' + positionId, null);
      });
    };

    // S5：非紧急平空优先尝试 2.5s BBO GTX Maker（降低双向 Taker 手续费），未全成再转常规 IOC/MARKET
    if (
      reduceOnly
      && params.preferMaker === true
      && !params.manualClose
      && !params.reorgUnwind
      && this.binance.capabilities.postOnly === true
      && !isZero(remaining)
      && cmp(remaining, rules.minQty) >= 0
    ) {
      if (signal.aborted) {
        return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: null };
      }
      const gtxLimit = book.bid;
      let gtxSendQty = floorToStep(min(remaining, rules.maxQty), rules.qtyStep);
      let gtxAccount: AccountSnapshot | null = null;
      try {
        const account = await this.readBoundAccount(signal);
        const pre = this.verifyBeforeSend(positionId, role, account, true);
        if (signal.aborted) {
          return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: null };
        }
        if (pre.adlDetected) {
          adlDetected = true;
          adlDeficit = pre.adlDeficit;
        }
        applyCloseShortCap(pre.maxCloseableRemoteShort);
        gtxSendQty = floorToStep(min(remaining, rules.maxQty), rules.qtyStep);
        gtxAccount = account;
      } catch (err) {
        const deferred = waitForPeer(err);
        if (deferred) return deferred;
        if (signal.aborted) {
          return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: null };
        }
        lastError = sanitizeExecError(err);
      }
      if (gtxAccount && !isZero(gtxSendQty) && cmp(gtxSendQty, rules.minQty) >= 0) {
        const account = gtxAccount;
        const clientOrderId = makeClientOrderId(role, 0);
        const gtxReq: OrderRequest = {
          clientOrderId,
          symbol: APYX_HEDGE_SYMBOL,
          side,
          positionSide: 'short',
          quantity: gtxSendQty,
          type: 'limit',
          limitPrice: gtxLimit,
          timeInForce: 'gtx',
          reduceOnly: true,
        };
        const gtxRec: ApyxHedgeRecord = {
          clientOrderId,
          binanceAccountKey: pos.binanceAccountKey,
          positionId,
          mode: 'live',
          role,
          attempt: 0,
          symbol: APYX_HEDGE_SYMBOL,
          side,
          positionSide: 'short',
          reduceOnly: true,
          orderType: 'LIMIT_GTX',
          limitPrice: gtxLimit,
          qty: gtxSendQty,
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
        let gtxReport: OrderReport | null = null;
        let gtxErr: unknown = null;
        try {
          gtxReport = await this.binance.place(this.binding, gtxReq, {
            signal,
            expectedAssetClass: 'equity',
            beforeSend: () => {
              persistBeforeSend(gtxRec, account, persisted);
              persisted = true;
            },
          });
        } catch (error) {
          gtxErr = error;
        }
        if (gtxReport !== null) {
          const ackAt = this.now();
          const filled = gtxReport.filledQuantity;
          const avg = gtxReport.averagePrice;
          const feeUsd = !isZero(filled) && avg ? estimatedStrcFeeUsd(mul(filled, avg)) : null;
          if (gtxReport.terminal) {
            const st: ApyxHedgeRecord['status'] = gtxReport.status === 'filled' ? 'filled'
              : !isZero(filled) ? 'partial' : gtxReport.status === 'rejected' ? 'rejected' : 'canceled';
            let saved: { hedge: ApyxHedgeRecord; deltaQty: string };
            try {
              saved = this.store.saveHedgeAndAccruePosition({
                ...gtxRec, filledQty: filled, avgPrice: avg, feeUsd, status: st, remoteId: gtxReport.remoteId, ackAt, error: null,
              }, ackAt);
            } catch (dbErr) {
              const reason = this.handleDbWriteFailure(clientOrderId, `GTX 终态回执(filled=${filled})`, dbErr);
              return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: reason };
            }
            countOrder(saved.hedge);
          } else {
            let resting: ApyxHedgeRecord;
            try {
              resting = this.store.saveHedgeAndAccruePosition({
                ...gtxRec, filledQty: filled, avgPrice: avg, feeUsd, status: 'unknown', remoteId: gtxReport.remoteId, ackAt, error: 'GTX Maker 挂单等待中',
              }, ackAt).hedge;
            } catch (dbErr) {
              const reason = this.handleDbWriteFailure(clientOrderId, `GTX 挂单回报(filled=${filled})`, dbErr);
              if (typeof this.binance.cancel === 'function') {
                const cancelCtrl = new AbortController();
                const cancelTimer = setTimeout(() => cancelCtrl.abort(new DOMException('GTX 落库失败尽责撤单超时', 'TimeoutError')), 3_000);
                cancelTimer.unref?.();
                try {
                  await this.binance.cancel(this.binding, gtxReq, {
                    signal: cancelCtrl.signal,
                    remoteId: gtxReport.remoteId,
                    expectedAssetClass: 'equity',
                    beforeSend: () => {},
                  });
                } catch { /* 尽责撤单失败已停机告警 */ } finally {
                  clearTimeout(cancelTimer);
                }
              }
              return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: reason };
            }
            await this.sleep(GTX_MAKER_WAIT_MS, signal);
            // P1-4（L084/P1-8）：即使等待期 signal 已中止，仍用独立 3s 未中止控制器尽责撤销静置 LIMIT_GTX 挂单，防残留挂单触发 L205/停机
            let canceledTerminal: OrderReport | null = null;
            const cancelCtrl = new AbortController();
            const cancelTimer = setTimeout(() => cancelCtrl.abort(new DOMException('GTX Maker 撤单超时', 'TimeoutError')), 3_000);
            cancelTimer.unref?.();
            try {
              canceledTerminal = await this.binance.cancel(this.binding, gtxReq, {
                signal: cancelCtrl.signal,
                remoteId: resting.remoteId,
                expectedAssetClass: 'equity',
                beforeSend: () => {},
              });
            } catch { /* fall through to reconcile */ } finally {
              clearTimeout(cancelTimer);
            }
            if (canceledTerminal?.terminal) {
              const cAt = this.now();
              const cFilled = canceledTerminal.filledQuantity;
              const cAvg = canceledTerminal.averagePrice ?? resting.avgPrice;
              const cFee = !isZero(cFilled) && cAvg ? estimatedStrcFeeUsd(mul(cFilled, cAvg)) : resting.feeUsd;
              const st: ApyxHedgeRecord['status'] = canceledTerminal.status === 'filled' ? 'filled'
                : !isZero(cFilled) ? 'partial' : 'canceled';
              let saved: { hedge: ApyxHedgeRecord; deltaQty: string };
              try {
                saved = this.store.saveHedgeAndAccruePosition({
                  ...resting, filledQty: cFilled, avgPrice: cAvg, feeUsd: cFee, status: st, remoteId: canceledTerminal.remoteId, ackAt: cAt, error: null,
                }, cAt);
              } catch (dbErr) {
                const reason = this.handleDbWriteFailure(clientOrderId, `GTX 撤单终态回执(filled=${cFilled})`, dbErr);
                return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: reason };
              }
              countOrder(saved.hedge);
              if (signal.aborted) {
                return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: null };
              }
            } else {
              if (signal.aborted) {
                return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: null };
              }
              const recov = await this.reconcileUnknownHedge(resting, gtxReq, positionId, signal, false, true);
              countOrder(recov.hedge);
              if (signal.aborted) {
                return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: null };
              }
              if (!recov.settled) {
                const reason = recov.reason ?? `Binance GTX Maker 平空单 ${clientOrderId} 撤单查证未结清`;
                this.escalateAttention(positionId, reason, recov.awaitingOriginal);
                return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: reason };
              }
            }
          }
        } else if (gtxErr !== null) {
          if (signal.aborted) {
            // P2-1：GTX 挂单发出后遇 signal.aborted 时，若已落盘（可能已在 Binance 挂上盘口），用独立 3s AbortController 尽责撤单并按结果落盘终态或 unknown
            if (persisted) {
              if (this.rejectedWithoutAcceptance(gtxErr, clientOrderId)) {
                try {
                  this.store.updateHedge({ ...gtxRec, status: 'rejected', ackAt: this.now(), error: sanitizeExecError(gtxErr) });
                } catch (dbErr) {
                  const reason = this.handleDbWriteFailure(clientOrderId, 'GTX 中止拒单落库', dbErr);
                  return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: reason };
                }
              } else {
                let canceledTerminal: OrderReport | null = null;
                if (typeof this.binance.cancel === 'function') {
                  const cancelCtrl = new AbortController();
                  const cancelTimer = setTimeout(() => cancelCtrl.abort(new DOMException('GTX Maker 中止尽责撤单超时', 'TimeoutError')), 3_000);
                  cancelTimer.unref?.();
                  try {
                    canceledTerminal = await this.binance.cancel(this.binding, gtxReq, {
                      signal: cancelCtrl.signal,
                      remoteId: null,
                      expectedAssetClass: 'equity',
                      beforeSend: () => {},
                    });
                  } catch { /* 撤单失败保持 unknown 待后续恢复核对 */ } finally {
                    clearTimeout(cancelTimer);
                  }
                }
                if (canceledTerminal?.terminal) {
                  const cAt = this.now();
                  const cFilled = canceledTerminal.filledQuantity;
                  const cAvg = canceledTerminal.averagePrice ?? gtxRec.avgPrice;
                  const cFee = !isZero(cFilled) && cAvg ? estimatedStrcFeeUsd(mul(cFilled, cAvg)) : gtxRec.feeUsd;
                  const st: ApyxHedgeRecord['status'] = canceledTerminal.status === 'filled' ? 'filled'
                    : !isZero(cFilled) ? 'partial' : canceledTerminal.status === 'rejected' ? 'rejected' : 'canceled';
                  let saved: { hedge: ApyxHedgeRecord; deltaQty: string };
                  try {
                    saved = this.store.saveHedgeAndAccruePosition({
                      ...gtxRec, filledQty: cFilled, avgPrice: cAvg, feeUsd: cFee, status: st, remoteId: canceledTerminal.remoteId, ackAt: cAt, error: null,
                    }, cAt);
                  } catch (dbErr) {
                    const reason = this.handleDbWriteFailure(clientOrderId, `GTX 中止撤单终态(filled=${cFilled})`, dbErr);
                    return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: reason };
                  }
                  countOrder(saved.hedge);
                } else {
                  try {
                    this.markHedgeUnknown(clientOrderId, sanitizeExecError(gtxErr));
                  } catch (dbErr) {
                    const reason = this.handleDbWriteFailure(clientOrderId, 'GTX 中止转 unknown 落库', dbErr);
                    return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: reason };
                  }
                }
              }
            }
            return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: null };
          }
          if (!persisted) {
            const deferred = waitForPeer(gtxErr);
            if (deferred) return deferred;
          }
          if (persisted) {
            if (this.rejectedWithoutAcceptance(gtxErr, clientOrderId)) {
              try {
                this.store.updateHedge({ ...gtxRec, status: 'rejected', ackAt: this.now(), error: sanitizeExecError(gtxErr) });
              } catch (dbErr) {
                const reason = this.handleDbWriteFailure(clientOrderId, 'GTX 拒单状态落库', dbErr);
                return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: reason };
              }
            } else {
              let unknownRec: ApyxHedgeRecord;
              try {
                unknownRec = this.markHedgeUnknown(clientOrderId, sanitizeExecError(gtxErr));
              } catch (dbErr) {
                const reason = this.handleDbWriteFailure(clientOrderId, 'GTX 未知状态落库', dbErr);
                return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: reason };
              }
              const recov = await this.reconcileUnknownHedge(unknownRec, gtxReq, positionId, signal, false, false);
              countOrder(recov.hedge);
              if (signal.aborted) {
                return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: null };
              }
              if (!recov.settled) {
                const reason = recov.reason ?? `Binance GTX 平空单 ${clientOrderId} 结果未知且查证未结清`;
                this.escalateAttention(positionId, reason, recov.awaitingOriginal);
                return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: reason };
              }
            }
          }
        }
      }
    }

    // S5 + P0-1：大额对冲（>$10k）采用外层切片循环 + 内层单片 1..maxAttempts 重试循环，每片独立按 LIMIT_IOC -> 兜底递进且单片超限即终止
    const initialRefPrice = side === 'buy' ? book.ask : book.bid;
    const slicePlan = await this.computeSlicePlan(remaining, side, initialRefPrice, rules, signal);
    if (signal.aborted) {
      return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: null };
    }
    let orderAttemptSeq = 0;

    for (let sliceIndex = 0; sliceIndex < slicePlan.sliceCount; sliceIndex++) {
      if (signal.aborted) {
        return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: null };
      }
      if (isZero(remaining) || cmp(remaining, rules.minQty) < 0) break;

      const isLastSlice = sliceIndex >= slicePlan.sliceCount - 1;
      let sliceBudgetLeft = slicePlan.sliceCount > 1 && !isLastSlice
        ? min(remaining, slicePlan.sliceQty)
        : remaining;
      let sliceCompleted = false;

      const advanceSliceProgress = (filledQty: string, priceRef: string): boolean => {
        if (isZero(remaining) || cmp(remaining, rules.minQty) < 0) return true;
        if (slicePlan.sliceCount > 1 && !isLastSlice && !isZero(filledQty)) {
          const nextSliceRem = sub(sliceBudgetLeft, filledQty);
          sliceBudgetLeft = cmp(nextSliceRem, '0') > 0 ? nextSliceRem : '0';
          if (cmp(sliceBudgetLeft, rules.minQty) < 0) return true;
          // #62 P1：非尾片部分成交后，若本片残余名义低于 Binance minNotional，直接滚入后续切片（不浪费重试也不误中止整单）
          if (!reduceOnly && cmp(mul(sliceBudgetLeft, priceRef), rules.minNotional) < 0) return true;
        }
        return false;
      };

      for (let sliceAttempt = 1; sliceAttempt <= maxAttempts; sliceAttempt++) {
        // P1-8：循环顶部优先检查 signal.aborted，严禁把取消/超时误标 attention 并停机
        if (signal.aborted) {
          return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: null };
        }
        if (isZero(remaining) || cmp(remaining, rules.minQty) < 0) {
          sliceCompleted = true;
          break;
        }
        const sliceTarget = slicePlan.sliceCount > 1 && !isLastSlice
          ? min(remaining, sliceBudgetLeft)
          : remaining;
        if (isZero(sliceTarget) || cmp(sliceTarget, rules.minQty) < 0) {
          sliceCompleted = true;
          break;
        }

        orderAttemptSeq++;
        if (orderAttemptSeq > 1) {
          try {
            book = await this.readBook(signal, config.maxStrcStaleSec * 1000);
          } catch (error) {
            if (signal.aborted) {
              return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: null };
            }
            lastError = `重读 Binance STRCUSDT 盘口失败：${sanitizeExecError(error)}`;
            if (sliceAttempt < maxAttempts) {
              await this.sleep(500, signal);
              if (signal.aborted) {
                return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: null };
              }
            }
            continue;
          }
        }

        const refPrice = side === 'buy' ? book.ask : book.bid;
        const useMarket = role === 'hedge'
          ? sliceAttempt === MAX_HEDGE_ATTEMPTS
          : sliceAttempt >= 4;

        const capQty = useMarket ? rules.maxMarketQty : rules.maxQty;
        let sendQty = floorToStep(min(sliceTarget, capQty), rules.qtyStep);
        if (isZero(sendQty) || cmp(sendQty, rules.minQty) < 0) {
          sliceCompleted = true;
          break;
        }

        if (!reduceOnly && cmp(mul(sendQty, refPrice), rules.minNotional) < 0) {
          // #62 P1 兜底：若非尾片单次残余名义低于 minNotional 但总剩余仍 >= minNotional，滚入后续切片继续完成，绝不误中断整单
          if (!isLastSlice && cmp(mul(remaining, refPrice), rules.minNotional) >= 0) {
            sliceCompleted = true;
            break;
          }
          lastError = `剩余对冲名义低于 Binance 最小下单额 ${rules.minNotional}`;
          break;
        }

        if (useMarket) {
          if (!config.hedgeMarketFallback && role === 'hedge') {
            lastError = '两轮 IOC 对冲未全成，且已关闭市价兜底';
            break;
          }
          // P1-13 / R3 (L084 / L100)：减险 reduceOnly 终轮放宽常规点差限制（normal=max(hedgeMaxSpreadBps*2,250)，默认 500 bps），
          // 终轮受有界应急上限保护（min(1000, max(normal*2, 500))，hedgeMaxSpreadBps=250 时默认到达硬顶 1000 bps，且终轮维持市价单）
          const isFinalUnwindRound = role === 'unwind' && sliceAttempt === MAX_UNWIND_ATTEMPTS;
          const normalUnwindSpreadLimit = Math.max(config.hedgeMaxSpreadBps * 2, 250);
          const finalUnwindSpreadLimit = this.finalUnwindMaxSpreadBps !== undefined
            ? Math.min(APYX_FINAL_UNWIND_HARD_MAX_SPREAD_BPS, Math.max(normalUnwindSpreadLimit, this.finalUnwindMaxSpreadBps))
            : Math.min(APYX_FINAL_UNWIND_HARD_MAX_SPREAD_BPS, Math.max(normalUnwindSpreadLimit * 2, APYX_FINAL_UNWIND_DEFAULT_MAX_SPREAD_BPS));
          const spreadLimit = isFinalUnwindRound
            ? finalUnwindSpreadLimit
            : (role === 'unwind' ? normalUnwindSpreadLimit : config.hedgeMaxSpreadBps);
          if (book.spreadBps >= spreadLimit) {
            lastError = isFinalUnwindRound
              ? `Binance STRCUSDT 减险平空终轮盘口点差过大（${book.spreadBps.toFixed(1)} bps >= 应急上限 ${spreadLimit} bps），拒绝市价扫单并转人工介入`
              : `Binance STRCUSDT 盘口点差过大（${book.spreadBps.toFixed(1)} bps >= ${spreadLimit} bps），拒绝市价兜底`;
            if (isFinalUnwindRound) {
              this.log(lastError);
            }
            if (sliceAttempt < maxAttempts) {
              await this.sleep(800, signal);
              if (signal.aborted) {
                return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: null };
              }
            }
            continue;
          }
          if (isFinalUnwindRound && book.spreadBps >= normalUnwindSpreadLimit) {
            const msg = `减险 reduceOnly 终轮在应急点差保护带内放宽执行（当前 ${book.spreadBps.toFixed(1)} bps，常规上限 ${normalUnwindSpreadLimit} bps，应急硬上限 ${spreadLimit} bps）`;
            this.log(msg);
            this.onAlert?.('apyx-fault', `【Apyx STRC 宽点差应急平空】${msg}`);
          }
        }

        let account: AccountSnapshot;
        let preVerify: ReturnType<ApyxStrcHedger['verifyBeforeSend']>;
        try {
          account = await this.readBoundAccount(signal);
          preVerify = this.verifyBeforeSend(positionId, role, account, true);
        } catch (error) {
          const deferred = waitForPeer(error);
          if (deferred) return deferred;
          if (signal.aborted) {
            return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: null };
          }
          if (!canSend(this.store.getPosition(positionId))) {
            return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: blocked };
          }
          const reason = `对冲单未发出即中止：${sanitizeExecError(error)}`;
          this.escalateAttention(positionId, reason);
          return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: reason };
        }
        if (signal.aborted) {
          return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: null };
        }
        if (preVerify.adlDetected) {
          adlDetected = true;
          adlDeficit = preVerify.adlDeficit;
        }
        if (reduceOnly) {
          applyCloseShortCap(preVerify.maxCloseableRemoteShort);
          const cappedTarget = slicePlan.sliceCount > 1 && !isLastSlice
            ? min(remaining, sliceBudgetLeft)
            : remaining;
          sendQty = floorToStep(min(cappedTarget, capQty), rules.qtyStep);
          if (isZero(sendQty) || cmp(sendQty, rules.minQty) < 0) {
            sliceCompleted = isZero(remaining) || cmp(remaining, rules.minQty) < 0;
            break;
          }
        }

        const slipBps = sliceAttempt === 1
          ? config.hedgeSlip1Bps
          : sliceAttempt === 2
            ? config.hedgeSlip2Bps
            : Math.min(500, config.hedgeSlip2Bps * 2);
        const limitPrice = useMarket
          ? null
          : priceAtOffsetBps(refPrice, side === 'buy' ? slipBps : -slipBps, rules.tickSize, side === 'buy' ? 'ceil' : 'floor');
        const clientOrderId = makeClientOrderId(role, orderAttemptSeq);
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
          attempt: orderAttemptSeq,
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
              persistBeforeSend(rec, account, persisted);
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
              const reason = this.handleDbWriteFailure(clientOrderId, '非终态回执', dbErr);
              return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: reason };
            }
            const recov = await this.reconcileUnknownHedge(saved.hedge, orderReq, positionId, signal, false, true);
            countOrder(recov.hedge);
            if (signal.aborted) {
              return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: null };
            }
            if (!recov.settled) {
              const reason = recov.reason ?? `Binance 非终态委托 ${clientOrderId} 查证未结清`;
              this.escalateAttention(positionId, reason, recov.awaitingOriginal);
              return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: reason };
            }
            if (advanceSliceProgress(recov.hedge.filledQty, refPrice)) {
              sliceCompleted = true;
              break;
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
            const reason = this.handleDbWriteFailure(clientOrderId, `成交回执(filled=${filled})`, dbErr);
            return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: reason };
          }

          countOrder(saved.hedge);
          if (advanceSliceProgress(saved.hedge.filledQty, refPrice)) {
            sliceCompleted = true;
            break;
          }
        } else {
          const errAt = this.now();
          const msg = sanitizeExecError(placeError);
          lastError = msg;

          if (!persisted) {
            const deferred = waitForPeer(placeError);
            if (deferred) return deferred;
            if (signal.aborted) {
              return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: null };
            }
            const reason = `对冲单未发出即中止：${msg}`;
            this.escalateAttention(positionId, reason);
            return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: reason };
          }

          if (this.rejectedWithoutAcceptance(placeError, clientOrderId)) {
            try {
              this.store.updateHedge({ ...rec, status: 'rejected', ackAt: errAt, error: msg });
            } catch (dbErr) {
              const reason = this.handleDbWriteFailure(clientOrderId, '拒单状态落库', dbErr);
              return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: reason };
            }
            if (sliceAttempt < maxAttempts) {
              await this.sleep(300, signal);
              if (signal.aborted) {
                return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: null };
              }
            }
            continue;
          }

          // 未知结果：严禁直接重发，走 L039/L091/L092/L093 严格查证
          let unknownRec: ApyxHedgeRecord;
          try {
            unknownRec = this.markHedgeUnknown(clientOrderId, msg);
          } catch (dbErr) {
            const reason = this.handleDbWriteFailure(clientOrderId, '未知状态落库', dbErr);
            return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: reason };
          }
          const recov = await this.reconcileUnknownHedge(unknownRec, orderReq, positionId, signal, false, false);
          countOrder(recov.hedge);
          if (signal.aborted) {
            return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: null };
          }
          if (!recov.settled) {
            const reason = recov.reason ?? `Binance 委托 ${clientOrderId} 结果未知且查证未结清`;
            this.escalateAttention(positionId, reason, recov.awaitingOriginal);
            return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: reason };
          }
          if (advanceSliceProgress(recov.hedge.filledQty, refPrice)) {
            sliceCompleted = true;
            break;
          }
        }
      }

      if (!sliceCompleted && !isZero(remaining) && cmp(remaining, rules.minQty) >= 0) {
        break;
      }
      if (!isLastSlice && !isZero(remaining) && cmp(remaining, rules.minQty) >= 0) {
        await this.sleep(350, signal);
        if (signal.aborted) {
          return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: null };
        }
      }
    }

    const finalRemaining = cmp(remaining, '0') > 0 ? remaining : '0';
    // P1-8：!ok 判定前优先检查 signal.aborted，严禁误标健康仓 attention
    if (signal.aborted) {
      return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: finalRemaining, attentionReason: null };
    }
    const remUsd = Number(finalRemaining) * Number(book.ask);
    const latestPos = this.store.getPosition(positionId);
    const hasAnyHedge = latestPos ? !isZero(latestPos.hedgedStrcQty) : !isZero(totalFilled);
    // unwind（减险平空）仅当残余为 0 或严格低于 minQty 才判完成，避免 >=minQty 且 <$15 残仓卡死无法结清；
    // 若触发 ADL 漂移且可安全平清余量低于 minQty 导致零成交，绝不静默判完成，须转人工核对。
    const adlZeroCloseBlocked = role === 'unwind' && adlDetected && isZero(totalFilled);
    const ok = role === 'unwind'
      ? (!adlZeroCloseBlocked && (isZero(finalRemaining) || cmp(finalRemaining, rules.minQty) < 0))
      : ((isZero(finalRemaining) || cmp(finalRemaining, rules.minQty) < 0 || remUsd < 15) && hasAnyHedge);
    if (!ok) {
      const reason = adlZeroCloseBlocked
        ? `Binance STRCUSDT 检测到 ADL 漂移（少 ${adlDeficit}）且可安全平清余量低于最小下单量 ${rules.minQty}，须人工核对`
        : (lastError ?? `Binance STRCUSDT ${role === 'hedge' ? '开空对冲' : '平空减仓'}后仍剩余 ${finalRemaining}（约 $${remUsd.toFixed(1)}）`);
      this.escalateAttention(positionId, reason);
      return {
        ok: false,
        filledQty: totalFilled,
        avgPrice: totalAvg,
        remainingQty: finalRemaining,
        attentionReason: reason,
        ...(adlDetected ? { adlDetected: true, adlDeficit } : {}),
      };
    }
    return {
      // 当前可新增的数量已执行完，保留原单期间不能把上层预平空推进到已完成。
      ok: originalsSettled(),
      filledQty: totalFilled,
      avgPrice: totalAvg,
      remainingQty: finalRemaining,
      attentionReason: null,
      ...(adlDetected ? { adlDetected: true, adlDeficit } : {}),
    };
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
  ): Promise<{ settled: boolean; hedge: ApyxHedgeRecord; reason: string | null; awaitingOriginal?: boolean }> {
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
    if (signal.aborted) {
      return { ...uncertain, reason: null };
    }
    try {
      await this.readBoundAccount(signal);
    } catch (error) {
      if (signal.aborted) return { ...uncertain, reason: null };
      return { ...uncertain, awaitingOriginal: !(error instanceof BoundAccountMismatchError), reason: `核对在途委托的 Binance 账户失败：${sanitizeExecError(error)}` };
    }
    if (signal.aborted) return { ...uncertain, reason: null };
    const validityMs = Math.max(10_000, this.binance.capabilities.requestValidityMs ?? 10_000);
    const schedule = isBootRecovery ? [0, 1500, 3000, 5000] : [1000, 2000, 3500, 5000, 6000, 7000];
    let current = this.store.getHedge(hedge.clientOrderId) ?? hedge;
    let sawWorkingOrder = initialSawWorking || current.remoteId !== null || !isZero(current.filledQty);
    let consecutiveNotFound = 0;
    let paddedValidity = false;

    for (let idx = 0; idx < schedule.length; idx++) {
      const delay = schedule[idx]!;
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
          if (!sawWorkingOrder && consecutiveNotFound >= 2) {
            if (elapsed >= validityMs) {
              const verify = await this.verifyZeroImpactOnAccount(current.clientOrderId, positionId, signal);
              if (verify.confirmedUncreated) {
                const rejected: ApyxHedgeRecord = {
                  ...current,
                  status: 'rejected',
                  ackAt: this.now(),
                  error: '满请求有效期连续查无且后置账户空仓/净仓核对一致，确认未创建',
                };
                try {
                  if (!this.store.rejectUncreatedHedge(rejected)) {
                    return { settled: false, hedge: this.store.getHedge(current.clientOrderId) ?? current,
                      reason: '原单在判定未创建前出现新证据或归属变化，保留原号继续核查' };
                  }
                } catch (dbErr) {
                  const reason = this.handleDbWriteFailure(current.clientOrderId, '核查确认未创建落库', dbErr);
                  return { settled: false, hedge: current, reason };
                }
                return { settled: true, hedge: rejected, reason: null };
              }
              return { settled: false, hedge: current, reason: verify.reason };
            }
            if (!paddedValidity && idx === schedule.length - 1) {
              // P2-2：冷启动或长有效期下总退避未覆盖 requestValidityMs 时，补等至 validityMs + 500ms 再做最终查单与账户核对
              paddedValidity = true;
              schedule.push(Math.max(500, validityMs - elapsed + 500));
            }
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
          let partialSaved: { hedge: ApyxHedgeRecord; deltaQty: string };
          try {
            partialSaved = this.store.saveHedgeAndAccruePosition({
              ...current,
              filledQty: filled,
              avgPrice: avg ?? current.avgPrice,
              feeUsd: feeUsd > 0 ? feeUsd : current.feeUsd,
              remoteId: report.remoteId,
              ackAt: t,
            }, t);
          } catch (dbErr) {
            const reason = this.handleDbWriteFailure(current.clientOrderId, `核查非终态回报(filled=${filled})`, dbErr);
            if (current.orderType === 'LIMIT_GTX' && typeof this.binance.cancel === 'function') {
              const cancelCtrl = new AbortController();
              const cancelTimer = setTimeout(() => cancelCtrl.abort(new DOMException('GTX 核查落库失败尽责撤单超时', 'TimeoutError')), 3_000);
              cancelTimer.unref?.();
              try {
                await this.binance.cancel(this.binding, orderReq, {
                  signal: cancelCtrl.signal,
                  remoteId: report.remoteId ?? current.remoteId,
                  expectedAssetClass: 'equity',
                  beforeSend: () => {},
                });
              } catch { /* 尽责撤单失败已停机告警 */ } finally {
                clearTimeout(cancelTimer);
              }
            }
            return { settled: false, hedge: current, reason };
          }
          current = partialSaved.hedge;
          // P1-4：静置 LIMIT_GTX 挂单在崩重启或撤单瞬态失败后仍处于 NEW/PARTIALLY_FILLED 时，主动先撤单再确认终态结清
          if (current.orderType === 'LIMIT_GTX' && typeof this.binance.cancel === 'function') {
            let cancelRep: OrderReport | null = null;
            const cancelCtrl = new AbortController();
            const cancelTimer = setTimeout(() => cancelCtrl.abort(new DOMException('GTX 恢复撤单超时', 'TimeoutError')), 3_000);
            cancelTimer.unref?.();
            try {
              cancelRep = await this.binance.cancel(this.binding, orderReq, {
                signal: cancelCtrl.signal,
                remoteId: current.remoteId,
                expectedAssetClass: 'equity',
                beforeSend: () => {},
              });
            } catch { /* next query will re-check */ } finally {
              clearTimeout(cancelTimer);
            }
            if (cancelRep?.terminal) {
              const ct = this.now();
              const cFilled = cancelRep.filledQuantity;
              const cAvg = cancelRep.averagePrice ?? current.avgPrice;
              const cFee = !isZero(cFilled) && cAvg ? estimatedStrcFeeUsd(mul(cFilled, cAvg)) : current.feeUsd;
              const cStatus: ApyxHedgeRecord['status'] =
                cancelRep.status === 'filled' ? 'filled'
                  : !isZero(cFilled) ? 'partial'
                    : cancelRep.status === 'rejected' ? 'rejected'
                      : 'canceled';
              let settledGtx: { hedge: ApyxHedgeRecord; deltaQty: string };
              try {
                settledGtx = this.store.saveHedgeAndAccruePosition({
                  ...current,
                  filledQty: cFilled,
                  avgPrice: cAvg,
                  feeUsd: cFee,
                  status: cStatus,
                  remoteId: cancelRep.remoteId,
                  ackAt: ct,
                  error: null,
                }, ct);
              } catch (dbErr) {
                const reason = this.handleDbWriteFailure(current.clientOrderId, `核查 GTX 撤单终态(filled=${cFilled})`, dbErr);
                return { settled: false, hedge: current, reason };
              }
              return { settled: true, hedge: settledGtx.hedge, reason: null };
            }
          }
          continue;
        }

        const finalStatus: ApyxHedgeRecord['status'] =
          report.status === 'filled' ? 'filled'
            : !isZero(filled) ? 'partial'
              : report.status === 'rejected' ? 'rejected'
                : 'canceled';
        const effectiveAvg = avg ?? current.avgPrice;
        let finalSaved: { hedge: ApyxHedgeRecord; deltaQty: string };
        try {
          finalSaved = this.store.saveHedgeAndAccruePosition({
            ...current,
            filledQty: filled,
            avgPrice: effectiveAvg,
            feeUsd: feeUsd > 0 ? feeUsd : null,
            status: finalStatus,
            remoteId: report.remoteId,
            ackAt: t,
            error: null,
          }, t);
        } catch (dbErr) {
          const reason = this.handleDbWriteFailure(current.clientOrderId, `核查终态回报(filled=${filled})`, dbErr);
          return { settled: false, hedge: current, reason };
        }
        return { settled: true, hedge: finalSaved.hedge, reason: null };
      } catch (error) {
        // L093：读失败必须清零连续空读计数
        consecutiveNotFound = 0;
        this.log(`核查未知对冲单 ${current.clientOrderId} 读失败：${sanitizeExecError(error)}`);
      }
    }

    if (signal.aborted) {
      return { settled: false, hedge: current, reason: null };
    }
    return {
      settled: false,
      hedge: current,
      awaitingOriginal: true,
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
    const requestedAt = this.now();
    let snap;
    try {
      snap = await this.readBoundAccount(signal);
    } catch (error) {
      return { confirmedUncreated: false, reason: `后置账户核对读取失败：${sanitizeExecError(error)}` };
    }
    if (!currentStrcSnapshot(snap.receivedAt, this.now(), undefined, requestedAt)) {
      return { confirmedUncreated: false, reason: '后置账户快照已过期或并非本轮读取，保留原委托待核' };
    }
    // 查单/读取账户期间可能收到活动订单证据或有人调整仓位。最后一次 await 后再核对双方账本。
    const key = hedgeAccountKey(this.binding);
    const original = this.store.getHedge(clientOrderId);
    const pos = this.store.getPosition(positionId);
    if (!original || !pos || pos.status === 'closed' || pos.binanceAccountKey !== key || original.binanceAccountKey !== key
      || pos.id !== original.positionId || original.remoteId !== null || !isZero(original.filledQty)) {
      return { confirmedUncreated: false, reason: '已观察到原委托或其仓位归属已变化，须按原号查清终态' };
    }
    const otherUnsettled = this.store.listUnsettledHedges().filter(h => h.clientOrderId !== clientOrderId && h.mode === 'live'
      && (!h.binanceAccountKey || h.binanceAccountKey === key));
    if (otherUnsettled.length > 0) {
      return { confirmedUncreated: false, reason: `存在其他未结 STRC 对冲单（${otherUnsettled[0]!.clientOrderId}），拒绝按账户净仓推定未创建` };
    }
    const allActive = this.store.listActivePositions('live');
    if (allActive.some(p => !p.binanceAccountKey)) {
      return { confirmedUncreated: false, reason: '仍有原 Binance 账户不明的持仓，无法核清净仓归属' };
    }
    if (allActive.some(p => p.binanceAccountKey === key && p.id !== positionId && p.status === 'attention')) {
      return { confirmedUncreated: false, reason: '存在其他待人工核对的 STRC 持仓，拒绝按账户净仓推定未创建' };
    }
    if (this.l205Coordinator && key) {
      const check = this.l205Coordinator.evaluateAccountSnapshot({
        engineId: 'cow',
        accountKey: key,
        snapshot: snap,
        allowOwnUnsettledOrders: false,
        excludeClientOrderId: clientOrderId,
        blockOnPeerUnsettled: true,
        blockOnPeerAttention: true,
        allowAdlForUnwind: false,
        selfLedgerFallback: this.readLocalSubLedger(key),
      });
      return { confirmedUncreated: check.status === 'ok', reason: check.reason };
    }
    const openForSym = snap.openOrders.filter(o => o.symbol === APYX_HEDGE_SYMBOL);
    if (openForSym.length > 0) {
      return { confirmedUncreated: false, reason: `Binance 账户仍有 ${openForSym.length} 笔 STRCUSDT 活动挂单，拒绝判未创建` };
    }
    const issue = this.netPositionIssue(snap);
    return { confirmedUncreated: issue === null, reason: issue };
  }

  private handleDbWriteFailure(clientOrderId: string, stage: string, dbErr: unknown): string {
    const reason = `Binance 对冲（${clientOrderId}，${stage}）落库失败，立即停机防重复发单或失真：${sanitizeExecError(dbErr)}`;
    this.log(reason);
    this.onHaltNeeded?.(reason);
    this.onAlert?.('apyx-fault', `【Apyx 数据库写失败】${reason}`);
    return reason;
  }

  private escalateAttention(positionId: string, reason: string, awaitingOriginal = false): void {
    try {
      this.store.tx(() => {
        const pos = this.store.getPosition(positionId);
        if (pos && pos.status !== 'closed') {
          if (awaitingOriginal && pos.status === 'attention' && this.store.hasManualShortClose(pos)) {
            if (!this.store.canArchiveManualShortClose(pos)) return;
            this.store.rememberManualOrderWait(pos, reason);
          }
          this.store.updatePosition({
            ...pos,
            status: 'attention',
            attentionReason: reason,
            updatedAt: this.now(),
          });
        }
      });
    } catch (dbErr) {
      const dbMsg = `升级持仓 ${positionId.slice(0, 8)} 为人工核对态写库失败：${sanitizeExecError(dbErr)}`;
      this.log(dbMsg);
      this.onAlert?.('apyx-fault', `【Apyx 数据库写失败】${dbMsg}`);
    }
    this.onHaltNeeded?.(reason);
    this.onAlert?.('apyx-fault', `【Apyx STRC 对冲异常】持仓 ${positionId.slice(0, 8)} 已转人工核对并触发停机：${reason}`);
  }
}
