// Apyx 跨引擎 L205 进程级同步占号锁 + 共享 STRCUSDT 子账本协调器（Phase 0 P1-7 + Phase 1 S5）。
// 职责：
// 1) 消除 CoW（exec-engine）与循环贷（flash-loop-engine）并发 start() / tryAutoResume() 的 TOCTOU 竞态；
// 2) 解除双引擎粗粒度互锁：共享同一 Binance 账户时按 accountKey 合并校验 remoteShort === sum(ownNetShort)，
//    并通过按 accountKey 隔离的串行对冲队列防止并发下单/查证竞态，解锁 CoW + 循环贷 24×7 并发实盘；
// 3) 支持独立 Binance 子账户模式（不同 accountKey 完全物理隔离，零互相等待）；
// 4) 对外部多头、外部额外空头与非归属挂单保持零容忍；对 ADL 减仓漂移（remoteShort < sum(ownNetShort)）
//    提供明确识别与告警，减险时从远端空仓扣除其他仓位的份额，并校验仍可能成交的挂单；
// 5) 任一在途对冲期间绝不 fail-open 清空既有 L205 阻断原因，任一引擎建库降级即 fail-closed 阻断共享账户。
import type { AccountBinding, AccountSnapshot, OpenOrder, Quote } from '../contracts.ts';
import type { OrderReport, VenueConnector } from '../connector.ts';
import { add, cmp, isZero, min, mul, sub } from '../decimal.ts';
import { APYX_HEDGE_SYMBOL } from './contracts.ts';
import { DEFAULT_APYX_EXEC_CONFIG, estimatedStrcFeeUsd, hedgeAccountKey, sanitizeExecError, type ApyxHedgeRecord } from './exec-types.ts';

export type ApyxL205EngineId = 'cow' | 'flash_loop';

/** 同账户其他仓位的已归属原单待核。获取终态后仍须重新执行全部发单检查。 */
export class ApyxPeerOrderPendingError extends Error {}

/** 撤单后的原号回报可能只确认受理或部分成交。两套账本保留同一证据，等终态再释放占用。 */
export function strcGtxCancelEvidence(order: ApyxHedgeRecord, report: OrderReport, ackAt: number) {
  if (report.clientOrderId !== order.clientOrderId || !report.remoteId || (order.remoteId && report.remoteId !== order.remoteId)
    || report.symbol !== order.symbol || report.side !== order.side || cmp(report.quantity, order.qty) !== 0) {
    throw new Error('GTX 撤单回报与原委托不一致，保留原号待核');
  }
  const filledQty = report.filledQuantity;
  const avgPrice = report.averagePrice;
  const feeUsd = !isZero(filledQty) && avgPrice ? estimatedStrcFeeUsd(mul(filledQty, avgPrice)) : order.feeUsd;
  const status: ApyxHedgeRecord['status'] = !report.terminal ? 'unknown'
    : report.status === 'filled' ? 'filled'
      : !isZero(filledQty) ? 'partial'
        : report.status === 'rejected' ? 'rejected' : 'canceled';
  return { filledQty, avgPrice, feeUsd, status, remoteId: report.remoteId, ackAt,
    error: report.terminal ? null : 'GTX 撤单后原委托尚未核清，继续按原号核对' };
}

/** receivedAt 是本机采样时间。查无后核销还要求快照来自最后一次查单之后发起的新读取。 */
export function currentStrcSnapshot(
  receivedAt: number, now: number, maxAgeMs = DEFAULT_APYX_EXEC_CONFIG.maxStrcStaleSec * 1000, notBefore = 0,
): boolean {
  return Number.isFinite(receivedAt) && receivedAt >= notBefore && receivedAt <= now && now - receivedAt <= maxAgeMs;
}

export interface StrcHedgeBook {
  bid: string;
  ask: string;
  spreadBps: number;
  /** 下游缓存按来源时间和接收时间中的较早者计龄。 */
  receivedAt: number;
  localReceivedAt: number;
}

export function currentStrcBook(book: StrcHedgeBook, now: number, maxAgeMs: number): boolean {
  return currentStrcSnapshot(book.localReceivedAt, now, maxAgeMs) && currentStrcSnapshot(book.receivedAt, now, maxAgeMs);
}

export function checkedStrcBook(quote: Quote, now: number, maxAgeMs: number): StrcHedgeBook {
  if (quote.complete === false) throw new Error('Binance STRCUSDT 盘口不完整（缺买一或卖一）');
  const bid = Number(quote.bid), ask = Number(quote.ask);
  if (!Number.isFinite(bid) || !Number.isFinite(ask) || bid <= 0 || ask < bid) {
    throw new Error('Binance STRCUSDT 盘口价格无效');
  }
  const source = quote.sourceTime ?? quote.receivedAt;
  if (source > now + 10_000) throw new Error('Binance STRCUSDT 盘口来源时间异常超前');
  const spreadBps = ((ask - bid) / ((ask + bid) / 2)) * 10_000;
  const book = { bid: quote.bid, ask: quote.ask, spreadBps: Math.round(spreadBps * 10) / 10,
    receivedAt: Math.min(quote.receivedAt, source), localReceivedAt: quote.receivedAt };
  if (!currentStrcBook(book, now, maxAgeMs)) {
    throw new Error(`Binance STRCUSDT 盘口已过期（${Math.round((now - book.receivedAt) / 1000)}s）`);
  }
  return book;
}

export interface ApyxL205KnownOrder {
  clientOrderId: string;
  remoteId: string | null;
}

export interface ApyxL205ParticipantLedger {
  /** 是否存在原 Binance 账户绑定缺失的活跃实盘持仓或在途委托（fail-closed）。 */
  hasUnknownBinding: boolean;
  /** 是否存在处于 attention 状态的本账户活跃实盘持仓。 */
  hasAttention: boolean;
  /** 本引擎在本账户下归属的净空仓总和（精确十进制字符串，已扣除已平空部分）。 */
  ownNetShort: string;
  /** 本地账本完整性异常原因（如平空超过开空）；非 null 时强制阻断。 */
  ledgerError: string | null;
  /** 本引擎在本账户下尚未结清（inflight/unknown）的 STRC 委托清单。 */
  unsettledOrders: readonly ApyxL205KnownOrder[];
  /** 本引擎当前在内存中正在执行对冲/查证的在途计数。 */
  inFlightCount: number;
  /** 本引擎当前是否在该账户上处于活跃/待恢复/有未结实盘占用态。 */
  activeOnAccount: boolean;
}

export interface ApyxL205Participant {
  readonly engineId: ApyxL205EngineId;
  /** 返回当前绑定的 hedgeAccountKey（如 binance:mainnet:uid:standard）；未配置返回 null。 */
  accountKey(): string | null;
  /** 同步读取指定 accountKey 下的本地子账本状态（只读 SQLite/内存，严禁发起网络 IO）。 */
  readLedger(accountKey: string): ApyxL205ParticipantLedger;
  /** 只在人工复核原单时读取。其他已双读的冻结单仅用于核对总仓，不代其记账。 */
  reviewPending?(accountKey: string, client: string, remoteId: string, self: boolean): string;
  /** 仅为原账户中已登记的在途原单保存交易所编号。 */
  rememberHedgeRemoteId?(accountKey: string, clientOrderId: string, remoteId: string): void;
  /** 供对外（oil 开关、native-spread）判断本引擎是否占用 STRCUSDT。 */
  isExternallyBusy(): boolean;
}

export interface ApyxL205ExternalChecks {
  readLocalL205?: () => ReadonlyMap<string, string>;
  peerBusySymbols?: () => ReadonlySet<string>;
}

export type ApyxL205DriftKind =
  | 'none'
  | 'degraded'
  | 'external_conflict'
  | 'exclusive_conflict'
  | 'participant_issue'
  | 'peer_unsettled'
  | 'external_long'
  | 'external_short'
  | 'adl_deficit'
  | 'unattributed_orders';

export interface ApyxL205AccountCheckResult {
  /**
   * - 'ok'：远端仓位/挂单与共享子账本核对通过（若 allowAdlForUnwind=true 且发生 ADL/外部空仓/非归属挂单，
   *         driftKind 保留具体漂移类型，调用方须发告警并严格按 maxCloseableRemoteShort 截断减仓）；
   * - 'busy_inflight'：同账户存在在途对冲操作，本次后台轮询未做最终结论，调用方严禁清空既有 l205BlockedReason；
   * - 'blocked'：存在确定性冲突、账本异常或读取失败，禁止开新单/对冲。
   */
  status: 'ok' | 'busy_inflight' | 'blocked';
  driftKind: ApyxL205DriftKind;
  reason: string | null;
  accountKey: string;
  byEngine: Partial<Record<ApyxL205EngineId, string>>;
  totalOwnNetShort: string;
  /** 须保留给其他引擎（及传入 targetPositionNetShort 时本引擎其余活跃仓位）的净空仓总量。 */
  otherOwnNetShort: string;
  remoteShort: string;
  remoteLong: string;
  /** remoteShort < totalOwnNetShort 时为两者差额，否则 '0'。 */
  adlDeficit: string;
  /** remoteShort > totalOwnNetShort 时为两者差额，否则 '0'。 */
  excessShort: string;
  /**
   * 统一权威减险平空上限（P0 #1）：
   *   min(selfClaimedNetShort, max(0, remoteShort - otherOwnNetShort))
   * 绝不占用兄弟引擎（或本引擎其他活跃仓位）的对冲空仓，亦绝不误平外部额外空仓。
   */
  maxCloseableRemoteShort: string;
  unattributedOpenOrders: readonly OpenOrder[];
  accountSnapshot: AccountSnapshot | null;
}

export interface ApyxCloseShortCapInput {
  /** 远端 Binance 账户当前 STRCUSDT 实际空仓量。 */
  remoteShort: string;
  /** 共享账户下全部已追踪引擎的合并本地净空仓总量（含本引擎与全部兄弟引擎）。 */
  totalOwnNetShort: string;
  /** 本引擎在本账户下归属的本地净空仓总量。 */
  selfEngineNetShort: string;
  /**
   * 可选：本次正在减险平空的单个仓位净空仓量。
   * - 传入时，otherOwnNetShort 保留「全部兄弟引擎 + 本引擎其他活跃仓位」的空仓；
   * - 省略时，按引擎级保留全部兄弟引擎的空仓。
   */
  targetPositionNetShort?: string | null;
}

export interface ApyxCloseShortCapResult {
  /** 本次平空可宣称的自身归属空仓量：min(targetPositionNetShort ?? selfEngineNetShort, selfEngineNetShort)。 */
  selfClaimedNetShort: string;
  /** 须保留给其他引擎（及本引擎其余活跃仓位）的净空仓总量。 */
  otherOwnNetShort: string;
  /** 扣除 otherOwnNetShort 后的远端可用空仓：max(0, remoteShort - otherOwnNetShort)。 */
  remoteAvailableAfterOthers: string;
  /** 最终安全可平空上限：min(selfClaimedNetShort, max(0, remoteShort - otherOwnNetShort))。 */
  maxCloseableShort: string;
}

function clampNonNegative(value: string): string {
  return cmp(value, '0') > 0 ? value : '0';
}

/** OpenOrder 只有身份字段。未知平空单可能先于本单成交，账户快照不能用来预留它的剩余量。 */
export function unattributedCloseOrderIssue(otherOwnNetShort: string, orderCount: number): string | null {
  if (orderCount === 0 || isZero(otherOwnNetShort)) return null;
  return `Binance 有 ${orderCount} 笔无法归属的 ${APYX_HEDGE_SYMBOL} 挂单或条件单，须保留其他仓位的 ${otherOwnNetShort} STRC 空单，待原单核清后再平空`;
}

/**
 * 统一权威减险平空上限计算（P0 #1，供 CoW 与 Flash-Loop 共用）：
 * - 在 ADL 或人工减仓（remoteShort < totalOwnNetShort）后，强制先扣减其他引擎（及本引擎其他活跃仓位）的净空仓
 *   otherOwnNetShort，确保任一引擎最多仅平 max(0, remoteShort - otherOwnNetShort)，绝不误平兄弟引擎对冲空仓；
 * - 在存在外部额外空仓（remoteShort > totalOwnNetShort）时，进一步由 selfClaimedNetShort 截断，绝不误平外部空仓。
 */
export function computeSafeCloseShortCap(input: ApyxCloseShortCapInput): ApyxCloseShortCapResult {
  const remote = clampNonNegative(input.remoteShort);
  const total = clampNonNegative(input.totalOwnNetShort);
  const selfEngine = min(clampNonNegative(input.selfEngineNetShort), total);
  const selfClaimedNetShort = input.targetPositionNetShort !== undefined && input.targetPositionNetShort !== null
    ? min(clampNonNegative(input.targetPositionNetShort), selfEngine)
    : selfEngine;
  const otherOwnNetShort = sub(total, selfClaimedNetShort);
  const remoteAvailableAfterOthers = cmp(remote, otherOwnNetShort) > 0
    ? sub(remote, otherOwnNetShort)
    : '0';
  const maxCloseableShort = min(selfClaimedNetShort, remoteAvailableAfterOthers);
  return {
    selfClaimedNetShort,
    otherOwnNetShort,
    remoteAvailableAfterOthers,
    maxCloseableShort,
  };
}

export type ApyxL205ActivationResult =
  | { ok: true; token: symbol }
  | { ok: false; reason: string };

export type ApyxL205CommitResult =
  | { ok: true }
  | { ok: false; reason: string };

export interface ApyxL205QuotaCheckInput {
  readonly accountKey: string;
  readonly symbol: string;
  /** 开仓预计对冲名义额（USD）；传入 null 时仅校验配额库可用性（fail-closed）。 */
  readonly notionalUsd: number | null;
  readonly reserve: boolean;
  readonly ttlMs?: number;
  readonly reason?: string;
}

export type ApyxL205QuotaCheckResult =
  | { readonly ok: true; readonly release?: () => void }
  | { readonly ok: false; readonly reason: string };

export interface ApyxL205CoordinatorOptions {
  /**
   * 是否允许 CoW 与 Flash-Loop 在同一 Binance 账户共享 STRCUSDT 子账本并 24×7 并发实盘（默认 true，Phase 1 S5）。
   * 设为 false 时退回同账户严格互斥模式，由进程级同步占号锁消除 TOCTOU 竞态。
   */
  allowConcurrentSameAccount?: boolean;
  /** 进程外部（locks / native_spread_rules）本地占用读取。 */
  readLocalL205?: () => ReadonlyMap<string, string>;
  /** 进程外部（非 Apyx 模块）忙碌标的集合。 */
  externalPeerBusySymbols?: () => ReadonlySet<string>;
  /** 平台级 L205 仲裁器查询钩子（统一覆盖全部 8 域及 fail-closed）。 */
  platformConflictCheck?: (accountKey: string, symbol: string) => string | null;
  /** 平台级 L205 名义配额仲裁钩子（开仓校验/原子预留与坏库 fail-closed；平仓减杠杆豁免）。 */
  platformQuotaCheck?: (input: ApyxL205QuotaCheckInput) => ApyxL205QuotaCheckResult;
}

const ENGINE_LABELS: Record<ApyxL205EngineId, string> = {
  cow: 'Apyx CoW 执行',
  flash_loop: 'Apyx 循环贷',
};

function defaultSleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise(resolve => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function makeBlockedResult(
  accountKey: string,
  driftKind: ApyxL205DriftKind,
  reason: string,
  partial: Partial<ApyxL205AccountCheckResult> = {},
): ApyxL205AccountCheckResult {
  return {
    status: 'blocked',
    driftKind,
    reason,
    accountKey,
    byEngine: partial.byEngine ?? {},
    totalOwnNetShort: partial.totalOwnNetShort ?? '0',
    otherOwnNetShort: partial.otherOwnNetShort ?? '0',
    remoteShort: partial.remoteShort ?? '0',
    remoteLong: partial.remoteLong ?? '0',
    adlDeficit: partial.adlDeficit ?? '0',
    excessShort: partial.excessShort ?? '0',
    maxCloseableRemoteShort: partial.maxCloseableRemoteShort ?? '0',
    unattributedOpenOrders: partial.unattributedOpenOrders ?? [],
    accountSnapshot: partial.accountSnapshot ?? null,
  };
}

export class ApyxL205Coordinator {
  readonly allowConcurrentSameAccount: boolean;
  private readonly readLocalL205?: () => ReadonlyMap<string, string>;
  private readonly externalPeerBusySymbols?: () => ReadonlySet<string>;
  private readonly platformConflictCheck?: (accountKey: string, symbol: string) => string | null;
  private readonly platformQuotaCheck?: (input: ApyxL205QuotaCheckInput) => ApyxL205QuotaCheckResult;

  private readonly participants = new Map<ApyxL205EngineId, ApyxL205Participant>();
  private readonly degradedErrors = new Map<ApyxL205EngineId, string>();
  private readonly detachedLedgers = new Map<ApyxL205EngineId, { clearAccounts: Set<string>; busy: boolean }>();

  // 进程级同步占号锁：按 accountKey 追踪 pending（正在异步预检启动中）与 active（已进入 running/live）。
  private readonly pendingClaims = new Map<ApyxL205EngineId, { accountKey: string; token: symbol }>();
  private readonly activeClaims = new Map<ApyxL205EngineId, { accountKey: string; token: symbol }>();

  // 按 Binance accountKey 隔离的串行对冲队列与单调版本号（同账户双引擎串行下单/核账，不同子账户完全并行）。
  private readonly accountQueues = new Map<string, Promise<unknown>>();
  private readonly inFlightByAccount = new Map<string, number>();
  private readonly inFlightByEngine = new Map<string, number>();
  private readonly versionByAccount = new Map<string, number>();

  constructor(options: ApyxL205CoordinatorOptions = {}) {
    this.allowConcurrentSameAccount = options.allowConcurrentSameAccount ?? true;
    this.readLocalL205 = options.readLocalL205;
    this.externalPeerBusySymbols = options.externalPeerBusySymbols;
    this.platformConflictCheck = options.platformConflictCheck;
    this.platformQuotaCheck = options.platformQuotaCheck;
  }

  registerParticipant(participant: ApyxL205Participant): () => void {
    this.participants.set(participant.engineId, participant);
    this.degradedErrors.delete(participant.engineId);
    this.detachedLedgers.delete(participant.engineId);
    return () => {
      if (this.participants.get(participant.engineId) !== participant) return;
      // 一个执行库可能先于兄弟引擎完成 drain；其账本离线期间，不能把已有持仓视为零。
      const clearAccounts = new Set<string>();
      const keys = new Set([...this.participants.values()].map(p => p.accountKey()));
      const bound = participant.accountKey();
      // 对其他平台模块的占用还包括已切换或解绑的历史账户。
      let busy: boolean;
      try { busy = participant.isExternallyBusy(); } catch { busy = true; }
      for (const key of keys) {
        if (!key) continue;
        try {
          const ledger = participant.readLedger(key);
          if (ledger.hasUnknownBinding || ledger.ledgerError || ledger.activeOnAccount || ledger.hasAttention
            || !isZero(ledger.ownNetShort) || ledger.unsettledOrders.length
            || (bound === key && ledger.inFlightCount > 0)) busy = true;
          else clearAccounts.add(key);
        } catch { busy = true; }
      }
      this.detachedLedgers.set(participant.engineId, { clearAccounts, busy });
      this.participants.delete(participant.engineId);
      this.releaseActivation(participant.engineId);
    };
  }

  /** 任一引擎已核实身份的账户快照，都可能是另一引擎断线期间唯一的受理证据。 */
  rememberAccountOpenOrders(accountKey: string, orders: readonly OpenOrder[], alreadyRecordedBy?: ApyxL205EngineId): void {
    for (const order of orders) {
      if (order.symbol !== APYX_HEDGE_SYMBOL || !order.clientOrderId || !order.remoteId) continue;
      for (const participant of this.participants.values()) {
        if (participant.engineId !== alreadyRecordedBy) {
          participant.rememberHedgeRemoteId?.(accountKey, order.clientOrderId, order.remoteId);
        }
      }
    }
  }

  /** 标记某引擎建库失败/降级（fail-closed：无法读取其子账本时禁止另一引擎操作共享账户）。 */
  markDegraded(engineId: ApyxL205EngineId, reason: string | null): void {
    if (reason && reason.trim()) {
      this.degradedErrors.set(engineId, reason.trim());
    } else {
      this.degradedErrors.delete(engineId);
    }
  }

  degradedReason(excludeEngineId?: ApyxL205EngineId, accountKey?: string): string | null {
    for (const [id, reason] of this.degradedErrors) {
      if (id !== excludeEngineId) {
        return `L205 安全阻断：${ENGINE_LABELS[id]}处于降级不可用态，无法核对共享 ${APYX_HEDGE_SYMBOL} 子账本（${reason}）`;
      }
    }
    for (const [id, ledger] of this.detachedLedgers) {
      if (id !== excludeEngineId && (accountKey ? !ledger.clearAccounts.has(accountKey) : ledger.busy)) {
        return `${ENGINE_LABELS[id]}账本已离线，须待该账本恢复后重新核对 ${APYX_HEDGE_SYMBOL} 持仓和委托`;
      }
    }
    return null;
  }

  /** 同步核验平台级 L205 开仓名义配额与配额库可用性（不扣减槽位，平仓/减杠杆豁免）。 */
  checkOpenQuota(input: { accountKey?: string | null; symbol?: string; notionalUsd: number | null }): { ok: true } | { ok: false; reason: string } {
    if (!this.platformQuotaCheck) return { ok: true };
    const resolvedKey = input.accountKey
      ?? [...this.participants.values()].map(p => p.accountKey()).find((k): k is string => Boolean(k))
      ?? '*';
    try {
      const res = this.platformQuotaCheck({
        accountKey: resolvedKey,
        symbol: input.symbol ?? APYX_HEDGE_SYMBOL,
        notionalUsd: input.notionalUsd,
        reserve: false,
      });
      return res.ok ? { ok: true } : { ok: false, reason: res.reason };
    } catch (error) {
      return { ok: false, reason: `L205 平台配额核对失败（fail-closed）：${sanitizeExecError(error)}` };
    }
  }

  /** 同步原子预留平台级 L205 开仓名义配额槽位（提交开仓前调用，结束后须调用返回的 release）。 */
  reserveOpenQuota(input: {
    accountKey?: string | null;
    symbol?: string;
    notionalUsd: number;
    ttlMs?: number;
    reason?: string;
  }): ApyxL205QuotaCheckResult {
    if (!this.platformQuotaCheck) return { ok: true };
    const resolvedKey = input.accountKey
      ?? [...this.participants.values()].map(p => p.accountKey()).find((k): k is string => Boolean(k))
      ?? '*';
    try {
      return this.platformQuotaCheck({
        accountKey: resolvedKey,
        symbol: input.symbol ?? APYX_HEDGE_SYMBOL,
        notionalUsd: input.notionalUsd,
        reserve: true,
        ...(input.ttlMs !== undefined ? { ttlMs: input.ttlMs } : {}),
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
      });
    } catch (error) {
      return { ok: false, reason: `L205 平台配额预留失败（fail-closed）：${sanitizeExecError(error)}` };
    }
  }

  /** 同步核验进程外部（locks / native-spread / 平台级 L205 仲裁器等非 Apyx 模块）是否占用 STRCUSDT。 */
  checkExternalConflict(extra?: ApyxL205ExternalChecks, accountKey?: string): string | null {
    const checkLocal = (fn?: () => ReadonlyMap<string, string>): string | null => {
      if (!fn) return null;
      const map = fn();
      const hit = map.get(APYX_HEDGE_SYMBOL);
      return hit ? `L205 本地冲突：${hit}` : null;
    };
    const localHit = checkLocal(this.readLocalL205) ?? checkLocal(extra?.readLocalL205);
    if (localHit) return localHit;
    if (this.externalPeerBusySymbols?.().has(APYX_HEDGE_SYMBOL) || extra?.peerBusySymbols?.().has(APYX_HEDGE_SYMBOL)) {
      return `L205 冲突：${APYX_HEDGE_SYMBOL} 正在被其他模块占用`;
    }
    if (this.platformConflictCheck) {
      const resolvedKey = accountKey
        ?? [...this.participants.values()].map(p => p.accountKey()).find((k): k is string => Boolean(k))
        ?? '*';
      try {
        const hit = this.platformConflictCheck(resolvedKey, APYX_HEDGE_SYMBOL);
        if (hit) return hit;
      } catch (error) {
        return `L205 平台仲裁核对失败（fail-closed）：${sanitizeExecError(error)}`;
      }
    }
    return null;
  }

  /** 检查除 selfEngineId 外是否已有其他 Apyx 引擎在该 accountKey 上激活、正在启动或持有活跃占用。 */
  private peerClaimReason(selfEngineId: ApyxL205EngineId, accountKey: string): string | null {
    for (const [id, claim] of this.activeClaims) {
      if (id !== selfEngineId && claim.accountKey === accountKey) {
        return `L205 冲突：${APYX_HEDGE_SYMBOL} 正在被 ${ENGINE_LABELS[id]} 实盘占用`;
      }
    }
    for (const [id, claim] of this.pendingClaims) {
      if (id !== selfEngineId && claim.accountKey === accountKey) {
        return `L205 冲突：${ENGINE_LABELS[id]} 正在并发启动/自动恢复 ${APYX_HEDGE_SYMBOL}`;
      }
    }
    for (const [id, p] of this.participants) {
      if (id === selfEngineId) continue;
      // P2-1：即便兄弟引擎已切至其他子账户或解绑，仍须核查其 SQLite 在目标 accountKey 下的历史持仓/未结单/未知绑定
      const ledger = p.readLedger(accountKey);
      const sameBound = p.accountKey() === accountKey;
      if (ledger.ledgerError) {
        return `L205 冲突：${ENGINE_LABELS[id]}子账本异常（${ledger.ledgerError}）`;
      }
      if (ledger.hasUnknownBinding) {
        return `L205 冲突：${ENGINE_LABELS[id]}存在原 Binance 账户不明的持仓或委托`;
      }
      if (ledger.activeOnAccount || !isZero(ledger.ownNetShort) || ledger.unsettledOrders.length > 0 || (sameBound && ledger.inFlightCount > 0)) {
        return `L205 冲突：${APYX_HEDGE_SYMBOL} 正在被 ${ENGINE_LABELS[id]} 占用`;
      }
    }
    return null;
  }

  /** P2-1：共享子账本模式下核查全部已注册兄弟引擎在目标 accountKey 下的账本完整性与未知绑定（含已切走子账户的历史留存）。 */
  private sharedPeerIntegrityReason(selfEngineId: ApyxL205EngineId, accountKey: string): string | null {
    for (const [id, p] of this.participants) {
      if (id === selfEngineId) continue;
      const ledger = p.readLedger(accountKey);
      if (ledger.ledgerError) {
        return `L205 冲突：${ENGINE_LABELS[id]}子账本异常（${ledger.ledgerError}）`;
      }
      if (ledger.hasUnknownBinding) {
        return `L205 冲突：${ENGINE_LABELS[id]}存在原 Binance 账户不明的持仓或委托`;
      }
    }
    return null;
  }

  /**
   * 第一阶段（同步）：在 start() / tryAutoResume() 异步预检前立刻登记同步占号锁，消除双引擎并发 TOCTOU。
   * 无论成功与否，启动流程中止或结束前必须在 finally 调用 releaseActivation(engineId, token)（若已 commit 则跳过释放）。
   */
  beginActivation(
    engineId: ApyxL205EngineId,
    accountKey: string,
    extra?: ApyxL205ExternalChecks,
    openNotionalUsd?: number | null,
  ): ApyxL205ActivationResult {
    const degraded = this.degradedReason(engineId, accountKey);
    if (degraded) return { ok: false, reason: degraded };
    const ext = this.checkExternalConflict(extra, accountKey);
    if (ext) return { ok: false, reason: ext };
    const quota = this.checkOpenQuota({ accountKey, notionalUsd: openNotionalUsd ?? null });
    if (!quota.ok) return { ok: false, reason: quota.reason };
    if (!this.allowConcurrentSameAccount) {
      const peerReason = this.peerClaimReason(engineId, accountKey);
      if (peerReason) return { ok: false, reason: peerReason };
    } else {
      const peerIntegrity = this.sharedPeerIntegrityReason(engineId, accountKey);
      if (peerIntegrity) return { ok: false, reason: peerIntegrity };
    }
    const token = Symbol(`l205-claim:${engineId}`);
    this.pendingClaims.set(engineId, { accountKey, token });
    return { ok: true, token };
  }

  /**
   * 第二阶段（同步，严禁在其与 status='running' 之间出现 await）：
   * 在全部异步 RPC/Binance 预检完成后，最终同步复核外部模块/降级/互斥状态并晋升为 active。
   */
  commitActivation(
    engineId: ApyxL205EngineId,
    accountKey: string,
    token: symbol,
    extra?: ApyxL205ExternalChecks,
    openNotionalUsd?: number | null,
  ): ApyxL205CommitResult {
    const pending = this.pendingClaims.get(engineId);
    if (!pending || pending.token !== token || pending.accountKey !== accountKey) {
      return { ok: false, reason: 'L205 同步占号锁已失效或被并发控制操作抢占' };
    }
    const degraded = this.degradedReason(engineId, accountKey);
    if (degraded) {
      this.pendingClaims.delete(engineId);
      return { ok: false, reason: degraded };
    }
    const ext = this.checkExternalConflict(extra, accountKey);
    if (ext) {
      this.pendingClaims.delete(engineId);
      return { ok: false, reason: ext };
    }
    const quota = this.checkOpenQuota({ accountKey, notionalUsd: openNotionalUsd ?? null });
    if (!quota.ok) {
      this.pendingClaims.delete(engineId);
      return { ok: false, reason: quota.reason };
    }
    if (!this.allowConcurrentSameAccount) {
      const peerReason = this.peerClaimReason(engineId, accountKey);
      if (peerReason) {
        this.pendingClaims.delete(engineId);
        return { ok: false, reason: peerReason };
      }
    } else {
      const peerIntegrity = this.sharedPeerIntegrityReason(engineId, accountKey);
      if (peerIntegrity) {
        this.pendingClaims.delete(engineId);
        return { ok: false, reason: peerIntegrity };
      }
    }
    this.pendingClaims.delete(engineId);
    this.activeClaims.set(engineId, { accountKey, token });
    return { ok: true };
  }

  /** 释放 pending 或 active 占号锁（传入 token 时仅释放匹配代次的锁，防止旧协程误清已激活的新会话）。 */
  releaseActivation(engineId: ApyxL205EngineId, token?: symbol): void {
    const pending = this.pendingClaims.get(engineId);
    if (pending && (token === undefined || pending.token === token)) {
      this.pendingClaims.delete(engineId);
    }
    const active = this.activeClaims.get(engineId);
    if (active && (token === undefined || active.token === token)) {
      this.activeClaims.delete(engineId);
    }
  }

  /** 同步查询指定 accountKey 上除自身外是否有其他已注册引擎共享同一 Binance 账户。 */
  isSharedAccount(accountKey: string): boolean {
    let count = 0;
    for (const p of this.participants.values()) {
      if (p.accountKey() === accountKey) count++;
    }
    return count > 1;
  }

  /** 查询是否存在任一引擎正在进行异步预检/占号激活（pendingClaims 非空）。 */
  hasPendingActivation(): boolean {
    return this.pendingClaims.size > 0;
  }

  private engineAccountKey(accountKey: string, engineId: ApyxL205EngineId): string {
    return `${accountKey}\0${engineId}`;
  }

  /** 按 Binance accountKey 串行化全部实盘对冲/平空/未知单查证操作；不同子账户互不阻塞。 */
  enqueueHedge<T>(accountKey: string, engineId: ApyxL205EngineId, fn: () => Promise<T>): Promise<T> {
    this.bumpAccountVersion(accountKey);
    const engAccKey = this.engineAccountKey(accountKey, engineId);
    const prev = this.accountQueues.get(accountKey) ?? Promise.resolve();
    const run = async (): Promise<T> => {
      this.inFlightByAccount.set(accountKey, (this.inFlightByAccount.get(accountKey) ?? 0) + 1);
      this.inFlightByEngine.set(engAccKey, (this.inFlightByEngine.get(engAccKey) ?? 0) + 1);
      try {
        return await fn();
      } finally {
        const nextAcc = Math.max(0, (this.inFlightByAccount.get(accountKey) ?? 1) - 1);
        if (nextAcc === 0) this.inFlightByAccount.delete(accountKey);
        else this.inFlightByAccount.set(accountKey, nextAcc);

        const nextEng = Math.max(0, (this.inFlightByEngine.get(engAccKey) ?? 1) - 1);
        if (nextEng === 0) this.inFlightByEngine.delete(engAccKey);
        else this.inFlightByEngine.set(engAccKey, nextEng);

        this.bumpAccountVersion(accountKey);
      }
    };
    const next = prev.then(run, run);
    const tail = next.catch(() => undefined);
    this.accountQueues.set(accountKey, tail);
    void tail.finally(() => {
      if (this.accountQueues.get(accountKey) === tail) {
        this.accountQueues.delete(accountKey);
      }
    });
    return next;
  }

  private bumpAccountVersion(accountKey: string): void {
    this.versionByAccount.set(accountKey, (this.versionByAccount.get(accountKey) ?? 0) + 1);
  }

  accountVersion(accountKey: string): number {
    return this.versionByAccount.get(accountKey) ?? 0;
  }

  reviewPending(accountKey: string, engineId: ApyxL205EngineId, client: string, remoteId: string) {
    let adjustment = '0';
    for (const id of ['cow', 'flash_loop'] as const) {
      const p = this.participants.get(id);
      if (!p?.reviewPending) return null;
      adjustment = add(adjustment, p.reviewPending(accountKey, client, remoteId, id === engineId));
    }
    return adjustment;
  }

  /** 统计同一 Binance 账户当前在途对冲任务数（聚合队列内 + 参与者本地自报）。 */
  accountInFlightCount(accountKey: string, excludeEngineId?: ApyxL205EngineId): number {
    let total = 0;
    if (excludeEngineId === undefined) {
      total = this.inFlightByAccount.get(accountKey) ?? 0;
    } else {
      const acc = this.inFlightByAccount.get(accountKey) ?? 0;
      const self = this.inFlightByEngine.get(this.engineAccountKey(accountKey, excludeEngineId)) ?? 0;
      total = Math.max(0, acc - self);
    }
    let participantSum = 0;
    for (const [id, p] of this.participants) {
      if (id === excludeEngineId) continue;
      if (p.accountKey() === accountKey) {
        participantSum += Math.max(0, p.readLedger(accountKey).inFlightCount);
      }
    }
    return Math.max(total, participantSum);
  }

  async waitAccountIdle(accountKey: string, timeoutMs = 5_000): Promise<void> {
    const tail = this.accountQueues.get(accountKey);
    if (!tail) return;
    await Promise.race([tail, defaultSleep(timeoutMs)]);
  }

  /** 对外（oil 开关、native-spread）统一出口：任一引擎降级、忙碌或持有占号锁即标记占用 STRCUSDT。 */
  busySymbols(): ReadonlySet<string> {
    if (this.degradedReason() || this.pendingClaims.size > 0 || this.activeClaims.size > 0) {
      return new Set([APYX_HEDGE_SYMBOL]);
    }
    for (const p of this.participants.values()) {
      if (p.isExternallyBusy()) return new Set([APYX_HEDGE_SYMBOL]);
    }
    return new Set();
  }

  /**
   * 统一权威平空上限查询（P0 #1）：汇总共享账户下全部已注册引擎的本地子账本，
   * 并调用 computeSafeCloseShortCap 计算本引擎（或指定单仓）可安全平清的 STRCUSDT 空仓上限。
   */
  computeCloseShortCap(params: {
    engineId: ApyxL205EngineId;
    accountKey: string;
    remoteShort: string;
    targetPositionNetShort?: string | null;
    selfLedgerFallback?: ApyxL205ParticipantLedger;
  }): ApyxCloseShortCapResult & {
    byEngine: Partial<Record<ApyxL205EngineId, string>>;
    totalOwnNetShort: string;
  } {
    const byEngine: Partial<Record<ApyxL205EngineId, string>> = {};
    let totalOwnNetShort = '0';
    const seen = new Set<ApyxL205EngineId>();
    const addLedger = (id: ApyxL205EngineId, ledger: ApyxL205ParticipantLedger) => {
      seen.add(id);
      const net = clampNonNegative(ledger.ownNetShort);
      byEngine[id] = net;
      totalOwnNetShort = add(totalOwnNetShort, net);
    };
    for (const [id, participant] of this.participants) {
      addLedger(id, participant.readLedger(params.accountKey));
    }
    if (!seen.has(params.engineId) && params.selfLedgerFallback) {
      addLedger(params.engineId, params.selfLedgerFallback);
    }
    const cap = computeSafeCloseShortCap({
      remoteShort: params.remoteShort,
      totalOwnNetShort,
      selfEngineNetShort: byEngine[params.engineId] ?? '0',
      targetPositionNetShort: params.targetPositionNetShort,
    });
    if (this.degradedReason(params.engineId, params.accountKey)) {
      return { ...cap, remoteAvailableAfterOthers: '0', maxCloseableShort: '0', byEngine, totalOwnNetShort };
    }
    return { ...cap, byEngine, totalOwnNetShort };
  }

  /**
   * 纯同步核验：对比 Binance AccountSnapshot 与该 accountKey 下所有已注册 Apyx 引擎的合并子账本。
   * 严格保证：
   * - remoteLong 必须为 0；
   * - 开仓/巡检/零影响判定（allowAdlForUnwind=false）：remoteShort === sum(ownNetShort) 且非归属挂单零容忍；
   * - 减险 reduceOnly 平空按实际剩余空仓扣除其他仓位的归属。存在未归属挂单且需要保护其他仓位时，等待原单核清。
   */
  evaluateAccountSnapshot(params: {
    engineId: ApyxL205EngineId;
    accountKey: string;
    snapshot: AccountSnapshot;
    extraExternal?: ApyxL205ExternalChecks;
    /** 允许匹配本引擎自身或共享子账本登记的未结委托挂单（默认 false，要求 0 挂单）。 */
    allowOwnUnsettledOrders?: boolean;
    /** 仅允许下列本引擎客户订单号作为挂单（若传，则额外过滤本引擎未结委托）。 */
    allowedSelfOrders?: readonly ApyxL205KnownOrder[];
    /** 核验某笔未知单零影响时排除该笔自身 clientOrderId。 */
    excludeClientOrderId?: string;
    /** 是否要求其他兄弟引擎不得有未结委托（默认 true；发新对冲或零影响判定时严防并发漂移）。 */
    blockOnPeerUnsettled?: boolean;
    /** 是否要求其他兄弟引擎不得有 attention 异常仓（零影响判定时必须 true）。 */
    blockOnPeerAttention?: boolean;
    /** 仅减险 reduceOnly 平空时设为 true：发现 ADL（remoteShort < totalOwnNetShort）仍放行按 maxCloseableRemoteShort 结清。 */
    allowAdlForUnwind?: boolean;
    /** 减险 reduceOnly 平空时是否允许在外部额外空仓或非归属挂单下继续平清本方空仓（默认跟随 allowAdlForUnwind）。 */
    allowExternalDriftForUnwind?: boolean;
    /** 可选：本次减险平空针对的单个仓位净空仓量；传入时同步保护本引擎其余活跃仓位与兄弟引擎空仓。 */
    targetPositionNetShort?: string | null;
    /** 若调用方未提前注册为 participant，可直接提供自身本地子账本作为兜底。 */
    selfLedgerFallback?: ApyxL205ParticipantLedger;
  }): ApyxL205AccountCheckResult {
    const {
      engineId,
      accountKey,
      snapshot,
      extraExternal,
      allowOwnUnsettledOrders = false,
      allowedSelfOrders,
      excludeClientOrderId,
      blockOnPeerUnsettled = true,
      blockOnPeerAttention = false,
      allowAdlForUnwind = false,
      allowExternalDriftForUnwind = allowAdlForUnwind,
      targetPositionNetShort,
      selfLedgerFallback,
    } = params;

    const degraded = this.degradedReason(engineId, accountKey);
    if (degraded) {
      return makeBlockedResult(accountKey, 'degraded', degraded, { accountSnapshot: snapshot });
    }
    const ext = this.checkExternalConflict(extraExternal, accountKey);
    if (ext) {
      return makeBlockedResult(accountKey, 'external_conflict', ext, { accountSnapshot: snapshot });
    }
    if (!this.allowConcurrentSameAccount) {
      const peerReason = this.peerClaimReason(engineId, accountKey);
      if (peerReason) {
        return makeBlockedResult(accountKey, 'exclusive_conflict', peerReason, { accountSnapshot: snapshot });
      }
    }

    const byEngine: Partial<Record<ApyxL205EngineId, string>> = {};
    let totalOwnNetShort = '0';
    const knownOrders: ApyxL205KnownOrder[] = [];

    const inspectedIds = new Set<ApyxL205EngineId>();
    const inspectLedger = (id: ApyxL205EngineId, ledger: ApyxL205ParticipantLedger): ApyxL205AccountCheckResult | null => {
      inspectedIds.add(id);
      if (ledger.ledgerError) {
        return makeBlockedResult(
          accountKey,
          'participant_issue',
          `${ENGINE_LABELS[id]}本地账本异常：${ledger.ledgerError}`,
          { byEngine, totalOwnNetShort, accountSnapshot: snapshot },
        );
      }
      if (ledger.hasUnknownBinding) {
        return makeBlockedResult(
          accountKey,
          'participant_issue',
          `${ENGINE_LABELS[id]}仍有原 Binance 账户不明的持仓或委托，无法核清净仓归属`,
          { byEngine, totalOwnNetShort, accountSnapshot: snapshot },
        );
      }
      if (cmp(ledger.ownNetShort, '0') < 0) {
        return makeBlockedResult(
          accountKey,
          'participant_issue',
          `${ENGINE_LABELS[id]}本地 STRC 平空累计超过开空，须人工核对`,
          { byEngine, totalOwnNetShort, accountSnapshot: snapshot },
        );
      }
      const isPeer = id !== engineId;
      const filteredUnsettled = ledger.unsettledOrders.filter(o => isPeer || o.clientOrderId !== excludeClientOrderId);
      if (isPeer && blockOnPeerUnsettled && filteredUnsettled.length > 0) {
        return makeBlockedResult(
          accountKey,
          filteredUnsettled.every(o => o.clientOrderId.trim()) ? 'peer_unsettled' : 'participant_issue',
          `同账户${ENGINE_LABELS[id]}仍有 ${filteredUnsettled.length} 笔未核清 STRC 委托（${filteredUnsettled[0]!.clientOrderId}）`,
          { byEngine, totalOwnNetShort, accountSnapshot: snapshot },
        );
      }
      if (isPeer && blockOnPeerAttention && ledger.hasAttention) {
        return makeBlockedResult(
          accountKey,
          'participant_issue',
          `同账户${ENGINE_LABELS[id]}存在待人工核对的 STRC 异常持仓，拒绝推定净仓未变动`,
          { byEngine, totalOwnNetShort, accountSnapshot: snapshot },
        );
      }
      byEngine[id] = ledger.ownNetShort;
      totalOwnNetShort = add(totalOwnNetShort, ledger.ownNetShort);
      if (allowOwnUnsettledOrders) {
        if (!isPeer && allowedSelfOrders) {
          for (const o of allowedSelfOrders) {
            if (o.clientOrderId !== excludeClientOrderId) knownOrders.push(o);
          }
        } else {
          for (const o of filteredUnsettled) knownOrders.push(o);
        }
      }
      return null;
    };

    for (const [id, participant] of this.participants) {
      // P2-1：全量检查所有已注册引擎在目标 accountKey 下的 SQLite 历史仓位/未结单/未知绑定（不因引擎切换子账户而漏检）
      const fail = inspectLedger(id, participant.readLedger(accountKey));
      if (fail) return fail;
    }
    if (!inspectedIds.has(engineId) && selfLedgerFallback) {
      const fail = inspectLedger(engineId, selfLedgerFallback);
      if (fail) return fail;
    }

    let remoteShort = '0';
    let remoteLong = '0';
    for (const row of snapshot.positions) {
      if (row.symbol.toUpperCase() !== APYX_HEDGE_SYMBOL) continue;
      if (row.side === 'long') remoteLong = add(remoteLong, row.quantity);
      if (row.side === 'short') remoteShort = add(remoteShort, row.quantity);
    }

    const cap = computeSafeCloseShortCap({
      remoteShort,
      totalOwnNetShort,
      selfEngineNetShort: byEngine[engineId] ?? '0',
      targetPositionNetShort,
    });

    if (!isZero(remoteLong)) {
      return makeBlockedResult(
        accountKey,
        'external_long',
        `Binance 账户存在外部 ${APYX_HEDGE_SYMBOL} 多头 ${remoteLong}`,
        {
          byEngine,
          totalOwnNetShort,
          otherOwnNetShort: cap.otherOwnNetShort,
          remoteShort,
          remoteLong,
          maxCloseableRemoteShort: '0',
          accountSnapshot: snapshot,
        },
      );
    }

    const symOpenOrders = snapshot.openOrders.filter(o => o.symbol.toUpperCase() === APYX_HEDGE_SYMBOL);
    const unattributedOpenOrders = symOpenOrders.filter(o => {
      if (!allowOwnUnsettledOrders) return true;
      return !knownOrders.some(k =>
        o.clientOrderId === k.clientOrderId && (k.remoteId === null || k.remoteId === o.remoteId),
      );
    });

    const diff = cmp(remoteShort, totalOwnNetShort);
    const adlDeficit = diff < 0 ? sub(totalOwnNetShort, remoteShort) : '0';
    const excessShort = diff > 0 ? sub(remoteShort, totalOwnNetShort) : '0';
    const breakdown = Object.entries(byEngine).map(([k, v]) => `${k}=${v}`).join(' + ');

    if (unattributedOpenOrders.length > 0) {
      const closeIssue = (allowAdlForUnwind || allowExternalDriftForUnwind)
        && unattributedCloseOrderIssue(cap.otherOwnNetShort, unattributedOpenOrders.length);
      if (closeIssue) {
        return makeBlockedResult(accountKey, 'unattributed_orders', closeIssue, {
          byEngine, totalOwnNetShort, otherOwnNetShort: cap.otherOwnNetShort, remoteShort, remoteLong,
          adlDeficit, excessShort, unattributedOpenOrders, accountSnapshot: snapshot,
        });
      }
      if (diff < 0) {
        const reason = `Binance 账户存在 ${unattributedOpenOrders.length} 笔无法归属的 ${APYX_HEDGE_SYMBOL} 挂单或条件单，且空仓（${remoteShort}）低于 Apyx 合并账本（${totalOwnNetShort}${breakdown ? `：${breakdown}` : ''}）少 ${adlDeficit}（疑似 ADL 减仓或外部平仓）`;
        const canUnwind = allowAdlForUnwind && allowExternalDriftForUnwind;
        return {
          status: canUnwind ? 'ok' : 'blocked',
          driftKind: canUnwind ? 'adl_deficit' : 'unattributed_orders',
          reason,
          accountKey,
          byEngine,
          totalOwnNetShort,
          otherOwnNetShort: cap.otherOwnNetShort,
          remoteShort,
          remoteLong,
          adlDeficit,
          excessShort: '0',
          maxCloseableRemoteShort: cap.maxCloseableShort,
          unattributedOpenOrders,
          accountSnapshot: snapshot,
        };
      }
      const reason = diff > 0
        ? `Binance 账户存在 ${unattributedOpenOrders.length} 笔无法归属的 ${APYX_HEDGE_SYMBOL} 挂单或条件单，且空仓（${remoteShort}）超出 Apyx 合并账本（${totalOwnNetShort}${breakdown ? `：${breakdown}` : ''}）共 ${excessShort}`
        : `Binance 账户存在 ${unattributedOpenOrders.length} 笔无法归属的 ${APYX_HEDGE_SYMBOL} 挂单或条件单，须人工核对`;
      return {
        status: allowExternalDriftForUnwind ? 'ok' : 'blocked',
        driftKind: 'unattributed_orders',
        reason,
        accountKey,
        byEngine,
        totalOwnNetShort,
        otherOwnNetShort: cap.otherOwnNetShort,
        remoteShort,
        remoteLong,
        adlDeficit: '0',
        excessShort,
        maxCloseableRemoteShort: cap.maxCloseableShort,
        unattributedOpenOrders,
        accountSnapshot: snapshot,
      };
    }

    if (diff > 0) {
      const reason = `Binance 账户 ${APYX_HEDGE_SYMBOL} 空仓（${remoteShort}）超出 Apyx 合并账本（${totalOwnNetShort}${breakdown ? `：${breakdown}` : ''}）共 ${excessShort}`;
      return {
        status: allowExternalDriftForUnwind ? 'ok' : 'blocked',
        driftKind: 'external_short',
        reason,
        accountKey,
        byEngine,
        totalOwnNetShort,
        otherOwnNetShort: cap.otherOwnNetShort,
        remoteShort,
        remoteLong,
        adlDeficit: '0',
        excessShort,
        maxCloseableRemoteShort: cap.maxCloseableShort,
        unattributedOpenOrders: [],
        accountSnapshot: snapshot,
      };
    }

    if (diff < 0) {
      const reason = `Binance 账户 ${APYX_HEDGE_SYMBOL} 空仓（${remoteShort}）低于 Apyx 合并账本（${totalOwnNetShort}${breakdown ? `：${breakdown}` : ''}）少 ${adlDeficit}（疑似 ADL 减仓或外部平仓）`;
      return {
        status: allowAdlForUnwind ? 'ok' : 'blocked',
        driftKind: 'adl_deficit',
        reason,
        accountKey,
        byEngine,
        totalOwnNetShort,
        otherOwnNetShort: cap.otherOwnNetShort,
        remoteShort,
        remoteLong,
        adlDeficit,
        excessShort: '0',
        maxCloseableRemoteShort: cap.maxCloseableShort,
        unattributedOpenOrders: [],
        accountSnapshot: snapshot,
      };
    }

    return {
      status: 'ok',
      driftKind: 'none',
      reason: null,
      accountKey,
      byEngine,
      totalOwnNetShort,
      otherOwnNetShort: cap.otherOwnNetShort,
      remoteShort,
      remoteLong,
      adlDeficit: '0',
      excessShort: '0',
      maxCloseableRemoteShort: cap.maxCloseableShort,
      unattributedOpenOrders: [],
      accountSnapshot: snapshot,
    };
  }

  /**
   * 端到端异步核验：强制调用 binance.account() 并校验真实 UID，结合共享子账本与在途并发保护得出结论。
   * - queued=true：进入 accountKey 串行队列后再读取并核验（用于 start/tryAutoResume/强刷核对）；
   * - insideHedgeQueue=true：调用方已在 enqueueHedge 内部（如 hedger.verifyBeforeSend），直接执行不自锁；
   * - 两者皆 false（后台周期轮询）：若同账户任一引擎在途，返回 status='busy_inflight'，严禁调用方清错！
   */
  async verifyAccount(params: {
    engineId: ApyxL205EngineId;
    binance: VenueConnector;
    binding: AccountBinding;
    signal: AbortSignal;
    queued?: boolean;
    insideHedgeQueue?: boolean;
    extraExternal?: ApyxL205ExternalChecks;
    allowOwnUnsettledOrders?: boolean;
    allowedSelfOrders?: readonly ApyxL205KnownOrder[];
    excludeClientOrderId?: string;
    blockOnPeerUnsettled?: boolean;
    blockOnPeerAttention?: boolean;
    allowAdlForUnwind?: boolean;
    allowExternalDriftForUnwind?: boolean;
    targetPositionNetShort?: string | null;
    selfLedgerFallback?: ApyxL205ParticipantLedger;
  }): Promise<ApyxL205AccountCheckResult> {
    const key = hedgeAccountKey(params.binding);
    if (!key) {
      return makeBlockedResult('invalid', 'participant_issue', 'Binance 执行账户绑定无效');
    }

    const degraded = this.degradedReason(params.engineId, key);
    if (degraded) return makeBlockedResult(key, 'degraded', degraded);
    const ext = this.checkExternalConflict(params.extraExternal, key);
    if (ext) return makeBlockedResult(key, 'external_conflict', ext);
    if (!this.allowConcurrentSameAccount) {
      const peerReason = this.peerClaimReason(params.engineId, key);
      if (peerReason) return makeBlockedResult(key, 'exclusive_conflict', peerReason);
    }

    const runCheck = async (serialized: boolean): Promise<ApyxL205AccountCheckResult> => {
      if (params.signal.aborted) {
        return makeBlockedResult(key, 'participant_issue', 'L205 隔离核验读取失败（请求已中止）');
      }
      const inFlightBefore = !serialized && this.accountInFlightCount(key) > 0;
      const verBefore = this.accountVersion(key);
      let snapshot: AccountSnapshot;
      try {
        snapshot = await params.binance.account(params.binding, [APYX_HEDGE_SYMBOL], { signal: params.signal });
        if (snapshot.venue !== 'binance' || snapshot.accountId !== params.binding.accountId) {
          return makeBlockedResult(key, 'participant_issue', 'Binance 返回的真实账户与原绑定不一致');
        }
        this.rememberAccountOpenOrders(key, snapshot.openOrders);
      } catch (error) {
        return makeBlockedResult(
          key,
          'participant_issue',
          `L205 隔离核验读取失败（fail-closed）：${sanitizeExecError(error)}`,
        );
      }
      // 即使存在同账户在途对冲，也绝不放过外部 STRC 多头（零容忍外部反向仓位）
      let remoteLongNow = '0';
      for (const row of snapshot.positions) {
        if (row.symbol.toUpperCase() === APYX_HEDGE_SYMBOL && row.side === 'long') {
          remoteLongNow = add(remoteLongNow, row.quantity);
        }
      }
      if (!isZero(remoteLongNow)) {
        return makeBlockedResult(
          key,
          'external_long',
          `Binance 账户存在外部 ${APYX_HEDGE_SYMBOL} 多头 ${remoteLongNow}`,
          { remoteLong: remoteLongNow, accountSnapshot: snapshot },
        );
      }
      // 非串行后台轮询期间若有引擎正在对冲，放弃空仓净额比对返回 busy_inflight（防瞬态假漂移，且严禁清错）
      if (inFlightBefore || (!serialized && (this.accountVersion(key) !== verBefore || this.accountInFlightCount(key) > 0))) {
        return {
          status: 'busy_inflight',
          driftKind: 'none',
          reason: null,
          accountKey: key,
          byEngine: {},
          totalOwnNetShort: '0',
          otherOwnNetShort: '0',
          remoteShort: '0',
          remoteLong: '0',
          adlDeficit: '0',
          excessShort: '0',
          maxCloseableRemoteShort: '0',
          unattributedOpenOrders: [],
          accountSnapshot: snapshot,
        };
      }
      return this.evaluateAccountSnapshot({
        engineId: params.engineId,
        accountKey: key,
        snapshot,
        extraExternal: params.extraExternal,
        allowOwnUnsettledOrders: params.allowOwnUnsettledOrders,
        allowedSelfOrders: params.allowedSelfOrders,
        excludeClientOrderId: params.excludeClientOrderId,
        blockOnPeerUnsettled: params.blockOnPeerUnsettled,
        blockOnPeerAttention: params.blockOnPeerAttention,
        allowAdlForUnwind: params.allowAdlForUnwind,
        allowExternalDriftForUnwind: params.allowExternalDriftForUnwind,
        targetPositionNetShort: params.targetPositionNetShort,
        selfLedgerFallback: params.selfLedgerFallback,
      });
    };

    if (params.insideHedgeQueue) {
      return runCheck(true);
    }
    if (params.queued) {
      return this.enqueueHedge(key, params.engineId, () => runCheck(true));
    }
    return runCheck(false);
  }
}

export function createApyxL205Coordinator(options: ApyxL205CoordinatorOptions = {}): ApyxL205Coordinator {
  return new ApyxL205Coordinator(options);
}
