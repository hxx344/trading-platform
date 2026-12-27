// Apyx 闪电循环贷专用 Binance STRCUSDT 串行对冲器（L205 / L212）。
import { VenueError } from '../../connector.ts';
import type { OrderReport, OrderRequest, VenueConnector } from '../../connector.ts';
import { ContractError } from '../../contracts.ts';
import type { AccountBinding, AccountSnapshot, Instrument, Quote } from '../../contracts.ts';
import { add, cmp, floorToStep, isZero, min, mul, sub } from '../../decimal.ts';
import { APYX_HEDGE_SYMBOL } from '../contracts.ts';
import { hedgeAccountKey, priceAtOffsetBps } from '../exec-types.ts';
import type { ApyxFlashLoopStore, FlashLoopHedgeInsert, FlashLoopHedgeRecord, FlashLoopHedgeRole, FlashLoopPositionRecord } from '../flash-loop-store.ts';
import { computeApyUsdHedgeQty, sanitizeFlashLoopError } from '../flash-loop-types.ts';
import type { FlashLoopConfig } from '../flash-loop-types.ts';
import { ApyxPeerOrderPendingError, computeSafeCloseShortCap, currentStrcSnapshot, unattributedCloseOrderIssue } from '../l205-coordinator.ts';
import type { ApyxL205Coordinator, ApyxL205ParticipantLedger } from '../l205-coordinator.ts';
import { hasWorkingHedgeEvidence, manualShortCloseReason, pendingLoopEvidence, unverifiedTip, waitingGtxReceipt, workingHedgeReceipt } from './receipt-events.ts';
import { BINANCE_TAKER_FEE_RATE, FLASH_LOOP_FINAL_UNWIND_DEFAULT_MAX_SPREAD_BPS, FLASH_LOOP_FINAL_UNWIND_HARD_MAX_SPREAD_BPS, GTX_CANCEL_TIMEOUT_MS, GTX_MAKER_WAIT_MS, HEDGE_MAX_SLICES, HEDGE_SLICE_TARGET_USD, HEDGE_SLICE_THRESHOLD_USD, MAX_HEDGE_ATTEMPTS, MAX_MAINT_MARGIN_RATIO, MAX_TRANSIENT_HEDGE_PREFLIGHT_RETRIES, MAX_UNWIND_ATTEMPTS, MIN_AVAILABLE_MARGIN_RATIO, MIN_LIQUIDATION_DISTANCE_PCT, RULES_TTL_MS, STRC_MAX_STALE_MS, TRANSIENT_HEDGE_PREFLIGHT_BACKOFF_MS, defaultSleep, isSecurityAttentionReason, isTransientBinanceReadError, makeClientOrderId, weightedAvg } from './types.ts';
import type { FlashLoopHaltKind, FlashLoopHedgeOutcome, FlashLoopStrcRules } from './types.ts';

interface HedgePreflight {
  maxCloseableRemoteShort: string | null;
  adlReason: string | null;
  accountReceivedAt: number;
}

/**
 * 专用 Binance STRCUSDT 串行对冲执行器（服务于 ApyxFlashLoopStore）。
 * 严守 L039 / L084 / L091 / L092 / L093 / L095 / L205 / L212（对齐 hedger.ts 账户归属、UID 强验、verifyBeforeSend、ADL 处置与 signal.aborted 防护）。
 */
export class FlashLoopStrcHedger {
  private readonly store: ApyxFlashLoopStore;
  private readonly binance?: VenueConnector;
  private readonly binding?: AccountBinding;
  private readonly l205Coordinator?: ApyxL205Coordinator;
  private readonly readSelfLedger?: (accountKey: string) => ApyxL205ParticipantLedger;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly onAlert?: (category: 'apyx-fault' | 'apyx-progress', text: string) => void;
  private readonly onHaltNeeded?: (reason: string, kind?: FlashLoopHaltKind) => void;
  private readonly log: (line: string) => void;
  private readonly finalUnwindMaxSpreadBps?: number;

  private queueTail: Promise<unknown> = Promise.resolve();
  private inflightCount = 0;
  private cachedRules: FlashLoopStrcRules | null = null;
  private lastQuote: { bid: string; ask: string; spreadBps: number; receivedAt: number } | null = null;
  private readonly transientPreflightFailures = new Map<string, number>();

  constructor(deps: {
    store: ApyxFlashLoopStore;
    binance?: VenueConnector;
    binanceBinding?: AccountBinding;
    l205Coordinator?: ApyxL205Coordinator;
    readSelfLedger?: (accountKey: string) => ApyxL205ParticipantLedger;
    now?: () => number;
    sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
    onAlert?: (category: 'apyx-fault' | 'apyx-progress', text: string) => void;
    onHaltNeeded?: (reason: string, kind?: FlashLoopHaltKind) => void;
    log?: (line: string) => void;
    finalUnwindMaxSpreadBps?: number;
  }) {
    this.store = deps.store;
    this.binance = deps.binance;
    this.binding = deps.binanceBinding;
    this.l205Coordinator = deps.l205Coordinator;
    this.readSelfLedger = deps.readSelfLedger;
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? defaultSleep;
    this.onAlert = deps.onAlert;
    this.onHaltNeeded = deps.onHaltNeeded;
    this.log = deps.log ?? (line => process.stderr.write(`[apyx-fl-hedger] ${line}\n`));
    this.finalUnwindMaxSpreadBps = deps.finalUnwindMaxSpreadBps !== undefined
      && Number.isFinite(deps.finalUnwindMaxSpreadBps)
      && deps.finalUnwindMaxSpreadBps > 0
      ? Math.min(FLASH_LOOP_FINAL_UNWIND_HARD_MAX_SPREAD_BPS, Math.round(deps.finalUnwindMaxSpreadBps))
      : undefined;
  }

  configured(): boolean {
    return Boolean(this.binance && this.binding);
  }

  accountId(): string | null {
    return this.binding?.accountId ?? null;
  }

  accountKey(): string | null {
    return hedgeAccountKey(this.binding);
  }

  activeInFlightCount(): number {
    return this.inflightCount;
  }

  lastRules(): FlashLoopStrcRules | null {
    return this.cachedRules;
  }

  lastBook(): { bid: string; ask: string; spreadBps: number; receivedAt: number } | null {
    return this.lastQuote;
  }

  /** P1-6：核对实盘持仓及名下 STRC 委托的原 Binance 账户归属（对齐 hedger.ts）。 */
  accountIssue(pos: FlashLoopPositionRecord): string | null {
    if (pos.mode !== 'live') return null;
    const currentKey = hedgeAccountKey(this.binding);
    if (!currentKey) return '未配置 Binance 执行账户，无法执行循环贷 STRCUSDT 对冲/平空';
    if (!pos.binanceAccountKey) return '循环贷持仓缺少原 Binance 账户绑定，须人工核对';
    if (pos.binanceAccountKey !== currentKey) return '当前 Binance 账户或模式与循环贷持仓原绑定不一致';
    const history = this.store.listHedgesByPosition(pos.id);
    if (history.some(h => h.mode !== 'live' || (
      h.binanceAccountKey !== pos.binanceAccountKey
      && (h.status === 'unknown' || h.status === 'inflight' || !isZero(h.filledQty))
    ))) {
      return '循环贷持仓的已成交或在途 STRC 委托缺少一致的原账户证据，须人工核对';
    }
    return null;
  }

  /** P1-6：发单与查证前强校验 Binance 返回的真实账户 UID，杜绝跨账户错配。 */
  async readBoundAccount(signal: AbortSignal): Promise<AccountSnapshot> {
    if (!this.binding || !this.binance) throw new Error('未配置 Binance 执行账户');
    const account = await this.binance.account(this.binding, [APYX_HEDGE_SYMBOL], { signal });
    if (account.venue !== 'binance' || account.accountId !== this.binding.accountId) {
      throw new Error('Binance 返回的真实账户与原绑定不一致');
    }
    this.recordOpenOrderEvidence(account);
    this.l205Coordinator?.rememberAccountOpenOrders(this.accountKey()!, account.openOrders, 'flash_loop');
    return account;
  }

  private recordOpenOrderEvidence(account: AccountSnapshot | null): void {
    if (account?.venue !== 'binance' || account.accountId !== this.binding?.accountId) return;
    for (const open of account.openOrders) {
      if (open.symbol.toUpperCase() !== APYX_HEDGE_SYMBOL || !open.clientOrderId) continue;
      this.store.rememberHedgeRemoteId(this.accountKey()!, open.clientOrderId, open.remoteId);
    }
  }

  /** P0-2（L205 / L212）：对齐 hedger.ts，落盘拒单前重读 SQLite，若已捕获 remoteId 或非零成交则严禁按拒单重发。 */
  private rejectedWithoutAcceptance(error: unknown, clientOrderId: string): FlashLoopHedgeRecord | null {
    if (!(error instanceof VenueError) || (error.kind !== 'rejected' && error.kind !== 'not-sent')) return null;
    const original = this.store.getHedge(clientOrderId);
    if (!original || original.remoteId !== null || !isZero(original.filledQty)) return null;
    return original;
  }

  /** P0-2（L205 / L212）：对齐 hedger.ts，转 unknown 落盘前重读数据库保留已捕获的 remoteId / filledQty / avgPrice / feeUsd。 */
  private markHedgeUnknown(clientOrderId: string, error: string, ackAt = this.now()): FlashLoopHedgeRecord {
    const original = this.store.getHedge(clientOrderId);
    if (!original) throw new Error('找不到已发送的原循环贷 STRC 委托');
    const unknown: FlashLoopHedgeRecord = { ...original, status: 'unknown', ackAt, error };
    this.store.updateHedge(unknown);
    return unknown;
  }

  /** P1-6 / P0 #1 / P1-13：发单前持仓与挂单预检（统一调用 l205Coordinator 安全平空上限 max(0, remoteShort - otherOwnNetShort)，绝不误平兄弟引擎或同引擎他仓）。 */
  private async verifyBeforeSend(
    pos: FlashLoopPositionRecord,
    role: FlashLoopHedgeRole,
    signal: AbortSignal,
  ): Promise<HedgePreflight> {
    const issue = this.accountIssue(pos);
    if (issue) throw new Error(issue);
    const key = hedgeAccountKey(this.binding);
    if (!key || !this.binance || !this.binding) {
      throw new Error('未配置 Binance 执行账户');
    }

    const pending = this.store.listUnsettledHedges().filter(
      h => h.mode === 'live' && (!h.binanceAccountKey || h.binanceAccountKey === key),
    );
    if (pending.length > 0) {
      if (pending.every(h => {
        const owner = this.store.getPosition(h.positionId);
        return h.clientOrderId.trim() && h.positionId !== pos.id && h.binanceAccountKey === key && owner?.mode === 'live'
          && owner.status !== 'closed' && owner.binanceAccountKey === key && !this.accountIssue(owner);
      })) {
        throw new ApyxPeerOrderPendingError('同账户其他持仓的 STRC 委托尚未核清');
      }
      throw new Error('同账户还有未核清的 STRC 委托，无法确定可下单数量');
    }
    const rawPosNet = sub(pos.hedgeQty, pos.unwoundHedgeQty);
    const thisPosNet = cmp(rawPosNet, '0') > 0 ? rawPosNet : '0';

    if (this.l205Coordinator) {
      const check = await this.l205Coordinator.verifyAccount({
        engineId: 'flash_loop',
        binance: this.binance,
        binding: this.binding,
        signal,
        insideHedgeQueue: true,
        blockOnPeerUnsettled: true,
        allowAdlForUnwind: role === 'unwind',
        allowExternalDriftForUnwind: role === 'unwind',
        targetPositionNetShort: role === 'unwind' ? thisPosNet : undefined,
        selfLedgerFallback: this.readSelfLedger?.(key),
      });
      this.recordOpenOrderEvidence(check.accountSnapshot);
      if (check.status !== 'ok') {
        if (check.driftKind === 'peer_unsettled') throw new ApyxPeerOrderPendingError(check.reason ?? '同账户兄弟引擎的 STRC 原单尚未核清');
        throw new Error(check.reason ?? 'Binance 发单前 L205 子账本核验未通过');
      }
      if (!check.accountSnapshot) throw new Error('缺少 Binance 账户核对快照');
      const accountReceivedAt = check.accountSnapshot.receivedAt;
      if (check.driftKind === 'adl_deficit') {
        const msg = check.reason ?? `检测到 Binance STRCUSDT 空仓少于本地账本（疑似 ADL）`;
        this.log(
          `减险平空检测到 ADL 漂移，保留他仓空单 ${check.otherOwnNetShort}，按安全平空上限 ${check.maxCloseableRemoteShort} 截断平清：${msg}`,
        );
        this.onAlert?.(
          'apyx-fault',
          `【Apyx 循环贷 Binance ADL 漂移】${msg}；已保留其他仓位空单 ${check.otherOwnNetShort}，减险通道按安全上限 ${check.maxCloseableRemoteShort} 平清本仓裸空`,
        );
        return { maxCloseableRemoteShort: check.maxCloseableRemoteShort, adlReason: msg, accountReceivedAt };
      }
      if (role === 'unwind' && (check.driftKind === 'external_short' || check.driftKind === 'unattributed_orders')) {
        this.log(`减险平空放行（${check.driftKind}），保留他仓空单 ${check.otherOwnNetShort}，按安全上限 ${check.maxCloseableRemoteShort} 截断：${check.reason ?? ''}`);
      }
      return { maxCloseableRemoteShort: check.maxCloseableRemoteShort, adlReason: null, accountReceivedAt };
    }

    // 无共享协调器时的独立强验回落（强制调用 binance.account() 校验 UID，并复用统一 computeSafeCloseShortCap 保护多仓隔离）
    const account = await this.readBoundAccount(signal);
    const openForSym = account.openOrders.filter(o => o.symbol.toUpperCase() === APYX_HEDGE_SYMBOL);
    if (role !== 'unwind' && openForSym.length > 0) {
      throw new Error('原 Binance 账户存在无法归属的 STRC 挂单，须人工核对');
    }
    let remoteLong = '0';
    let remoteShort = '0';
    for (const row of account.positions) {
      if (row.symbol.toUpperCase() !== APYX_HEDGE_SYMBOL) continue;
      if (row.side === 'long') remoteLong = add(remoteLong, row.quantity);
      if (row.side === 'short') remoteShort = add(remoteShort, row.quantity);
    }
    if (!isZero(remoteLong)) {
      throw new Error(`Binance 账户存在外部 ${APYX_HEDGE_SYMBOL} 多头 ${remoteLong}`);
    }
    let localNetShort = '0';
    for (const p of this.store.listActivePositions('live')) {
      const hasExposure = !isZero(p.hedgeQty) || !isZero(p.unwoundHedgeQty) || p.status === 'hedging';
      if (hasExposure && !p.binanceAccountKey) {
        throw new Error('仍有原 Binance 账户不明的循环贷持仓，无法核清净仓归属');
      }
      if (p.binanceAccountKey !== key) continue;
      const net = sub(p.hedgeQty, p.unwoundHedgeQty);
      if (cmp(net, '0') < 0) throw new Error('本地循环贷 STRC 平空累计超过开空，须人工核对');
      localNetShort = add(localNetShort, net);
    }
    const cap = computeSafeCloseShortCap({
      remoteShort,
      totalOwnNetShort: localNetShort,
      selfEngineNetShort: localNetShort,
      targetPositionNetShort: role === 'unwind' ? thisPosNet : undefined,
    });
    const orderIssue = role === 'unwind' && unattributedCloseOrderIssue(cap.otherOwnNetShort, openForSym.length);
    if (orderIssue) throw new Error(orderIssue);
    const diff = cmp(remoteShort, localNetShort);
    if (diff > 0) {
      if (role !== 'unwind') {
        throw new Error(`Binance 账户 ${APYX_HEDGE_SYMBOL} 空仓（${remoteShort}）超出本地循环贷账本（${localNetShort}）`);
      }
      return { maxCloseableRemoteShort: cap.maxCloseableShort, adlReason: null, accountReceivedAt: account.receivedAt };
    }
    if (diff < 0) {
      const deficit = sub(localNetShort, remoteShort);
      const msg = `Binance 账户 ${APYX_HEDGE_SYMBOL} 空仓（${remoteShort}）低于本地循环贷账本（${localNetShort}）少 ${deficit}（疑似 ADL 减仓或外部平仓）`;
      if (role !== 'unwind') {
        throw new Error(msg);
      }
      this.log(`减险平空检测到 ADL 漂移，保留他仓空单 ${cap.otherOwnNetShort}，按安全上限 ${cap.maxCloseableShort} 截断平清：${msg}`);
      this.onAlert?.('apyx-fault', `【Apyx 循环贷 Binance ADL 漂移】${msg}；已保留其他仓位空单 ${cap.otherOwnNetShort}，减险通道按安全上限 ${cap.maxCloseableShort} 平清剩余裸空`);
      return { maxCloseableRemoteShort: cap.maxCloseableShort, adlReason: msg, accountReceivedAt: account.receivedAt };
    }
    return { maxCloseableRemoteShort: cap.maxCloseableShort, adlReason: null, accountReceivedAt: account.receivedAt };
  }

  /** P1-D5（对齐 hedger.ts:426-468）：开空前校验 Binance 可用保证金、维持保证金率（支持 Portfolio Margin marginBalance）与 STRC 空仓强平距离，缺字段/空串一律 fail-closed。 */
  async checkOpenMarginPreflight(notionalUsd: number, signal: AbortSignal): Promise<{ ok: boolean; reason: string | null }> {
    if (!this.binance || !this.binding) return { ok: false, reason: '未配置 Binance 执行账户' };
    if (typeof this.binance.accountBalance === 'function') {
      const bal = await this.binance.accountBalance(this.binding, { signal });
      if (!bal || bal.venue !== 'binance' || bal.accountId !== this.binding.accountId) {
        return { ok: false, reason: 'Binance 保证金快照账户身份与原绑定不一致' };
      }
      const isPresent = (v: unknown): v is string | number =>
        v !== null && v !== undefined && (typeof v !== 'string' || v.trim() !== '');
      const rawAvailable = isPresent(bal.available)
        ? bal.available
        : (isPresent(bal.usdt?.available) ? bal.usdt!.available : null);
      const available = rawAvailable !== null ? Number(rawAvailable) : null;
      const rawMarginBalance = (bal as { marginBalance?: string | null }).marginBalance ?? bal.equity;
      const equity = isPresent(rawMarginBalance) ? Number(rawMarginBalance) : null;
      const maintMargin = isPresent(bal.maintMargin) ? Number(bal.maintMargin) : null;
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

  /** 对 Binance 只读预检执行有界瞬时重试（确定性/安全错误零重试立即抛出）。 */
  private async runPreflightWithRetry<T>(fn: () => Promise<T>, signal: AbortSignal): Promise<T> {
    let lastError: unknown;
    for (let attempt = 0; attempt <= TRANSIENT_HEDGE_PREFLIGHT_BACKOFF_MS.length; attempt++) {
      if (signal.aborted) {
        throw signal.reason ?? new DOMException('请求已中止', 'AbortError');
      }
      try {
        return await fn();
      } catch (error) {
        lastError = error;
        if (signal.aborted || !isTransientBinanceReadError(error) || attempt >= TRANSIENT_HEDGE_PREFLIGHT_BACKOFF_MS.length) {
          throw error;
        }
        await this.sleep(TRANSIENT_HEDGE_PREFLIGHT_BACKOFF_MS[attempt]!, signal);
      }
    }
    throw lastError;
  }

  private handlePreflightFailure(
    positionId: string,
    pos: FlashLoopPositionRecord,
    role: FlashLoopHedgeRole,
    reason: string,
    error: unknown,
    fallbackRemaining: string,
    pendingSale = false,
  ): FlashLoopHedgeOutcome {
    if (error instanceof ApyxPeerOrderPendingError || pendingSale && isTransientBinanceReadError(error)) {
      return { ok: false, retryable: true, filledQty: '0', avgPrice: null, remainingQty: fallbackRemaining, attentionReason: null };
    }
    // P2：链上开仓确认后的单次瞬时 Binance 只读失败，保留 hedging 状态待下一拍自动恢复，仅超有界次数后才升格人工 + 熔断
    if (role === 'hedge' && pos.status === 'hedging' && isTransientBinanceReadError(error)) {
      const nextCount = (this.transientPreflightFailures.get(positionId) ?? 0) + 1;
      if (nextCount < MAX_TRANSIENT_HEDGE_PREFLIGHT_RETRIES) {
        this.transientPreflightFailures.set(positionId, nextCount);
        this.log(
          `持仓 ${positionId.slice(0, 8)} 开仓后 Binance 只读预检瞬时失败（第 ${nextCount}/${MAX_TRANSIENT_HEDGE_PREFLIGHT_RETRIES} 次），保留 hedging 待下拍重试：${reason}`,
        );
        return {
          ok: false,
          filledQty: '0',
          avgPrice: null,
          remainingQty: fallbackRemaining,
          attentionReason: null,
          retryable: true,
        };
      }
      this.transientPreflightFailures.delete(positionId);
    }
    this.escalateAttention(positionId, reason);
    return { ok: false, filledQty: '0', avgPrice: null, remainingQty: fallbackRemaining, attentionReason: reason };
  }

  async waitIdle(timeoutMs = 5_000): Promise<void> {
    const key = hedgeAccountKey(this.binding);
    if (this.l205Coordinator && key) {
      await this.l205Coordinator.waitAccountIdle(key, timeoutMs);
    }
    if (this.inflightCount === 0) return;
    await Promise.race([this.queueTail, this.sleep(timeoutMs)]);
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const key = hedgeAccountKey(this.binding);
    this.inflightCount++;
    const wrapped = async (): Promise<T> => {
      try { return await fn(); } finally { this.inflightCount--; }
    };
    if (this.l205Coordinator && key) {
      const next = this.l205Coordinator.enqueueHedge(key, 'flash_loop', wrapped);
      this.queueTail = next.catch(() => undefined);
      return next;
    }
    const next = this.queueTail.then(wrapped, wrapped);
    this.queueTail = next.catch(() => undefined);
    return next;
  }

  async readRules(signal: AbortSignal, force = false): Promise<FlashLoopStrcRules> {
    if (!this.binance) throw new Error('未配置 Binance 执行账户');
    const t = this.now();
    if (!force && this.cachedRules && t - this.cachedRules.fetchedAt < RULES_TTL_MS) {
      return this.cachedRules;
    }
    const inst: Instrument = await this.binance.instrument(APYX_HEDGE_SYMBOL, { signal });
    const rules: FlashLoopStrcRules = {
      symbol: APYX_HEDGE_SYMBOL,
      tickSize: inst.tickSize,
      qtyStep: inst.quantityStep,
      minQty: inst.minQuantity,
      maxQty: inst.maxQuantity ?? '100000',
      maxMarketQty: inst.maxMarketQuantity ?? inst.maxQuantity ?? '100000',
      minNotional: inst.minNotional ?? '5',
      fetchedAt: this.now(),
    };
    this.cachedRules = rules;
    return rules;
  }

  async readBook(signal: AbortSignal, maxAgeMs = STRC_MAX_STALE_MS): Promise<{ bid: string; ask: string; spreadBps: number; receivedAt: number }> {
    if (!this.binance) throw new Error('未配置 Binance 执行账户');
    const quote: Quote = await this.binance.quote(APYX_HEDGE_SYMBOL, { signal });
    if (quote.complete === false) throw new Error('Binance STRCUSDT 盘口不完整');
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

  checkApyHedgeable(params: {
    apyQty18: bigint;
    vaultRate18: bigint;
    effectiveAnchorCr: number;
    hedgeRatio: number;
    strcRefPrice: string;
    rules: FlashLoopStrcRules;
  }): { ok: boolean; qty: string; notionalUsd: number; reason: string | null } {
    const computed = computeApyUsdHedgeQty({
      apyQty18: params.apyQty18,
      vaultRate18: params.vaultRate18,
      effectiveAnchorCr: params.effectiveAnchorCr,
      hedgeRatio: params.hedgeRatio,
      strcRefPrice: params.strcRefPrice,
      qtyStep: params.rules.qtyStep,
    });
    if (isZero(computed.qty) || cmp(computed.qty, params.rules.minQty) < 0) {
      return {
        ok: false,
        qty: computed.qty,
        notionalUsd: computed.targetNotionalUsd,
        reason: `折算 STRCUSDT 对冲数量 ${computed.qty} 低于 Binance 最小下单量 ${params.rules.minQty}`,
      };
    }
    const requiredNotional = Number(params.rules.minNotional) * 1.25;
    if (computed.targetNotionalUsd < requiredNotional) {
      return {
        ok: false,
        qty: computed.qty,
        notionalUsd: computed.targetNotionalUsd,
        reason: `折算 STRCUSDT 对冲名义 $${computed.targetNotionalUsd.toFixed(1)} 低于安全下限 $${requiredNotional.toFixed(1)}`,
      };
    }
    return { ok: true, qty: computed.qty, notionalUsd: computed.targetNotionalUsd, reason: null };
  }

  pendingOpenEvidence(pos: FlashLoopPositionRecord): boolean {
    if (pos.mode !== 'live') return false;
    const origin = pos.openTxHash ? this.store.getTxByHash(pos.openTxHash) : null;
    if (origin) return origin.finalityState === 'reorged' || (origin.finalityState === 'tip_confirmed' && unverifiedTip(origin));
    return this.store.listTipConfirmedTxs('live', pos.vaultAddress).some(tx => tx.kind === 'open' && tx.positionId === pos.id && unverifiedTip(tx));
  }

  private automaticLegHold(pos: FlashLoopPositionRecord, role: FlashLoopHedgeRole, manual?: boolean): string | null {
    if (pos.status === 'closed') return '循环贷持仓已归档';
    if (role === 'hedge' && pos.status !== 'hedging') return '循环贷持仓已退出开空对冲状态';
    if (manual && pos.status === 'hedging') return '该持仓正在执行开空对冲';
    if (role === 'hedge' && this.store.getMeta(`manual_short_close:${pos.id}`) !== null) return manualShortCloseReason(pos);
    if (role === 'hedge' && this.store.getMeta(`late_open_sale:${pos.id}`) !== null) return '原开空单与已撤押数量尚待核清';
    if (role === 'hedge' && pos.mode === 'live' && pos.closedCollateralApyRaw !== '0') return '持仓已有撤押记录，须按实际剩余抵押核对原开空目标';
    if (pos.mode !== 'live' || manual) return null;
    const ledgerHold = this.store.getMeta(`reorg_ledger_hold:${pos.id}`);
    if (ledgerHold) return ledgerHold;
    if (role === 'hedge') return this.pendingOpenEvidence(pos) ? pendingLoopEvidence : null;
    return this.store.getMeta(`collateral_sale_hold:${pos.id}`);
  }

  hedgePosition(positionId: string, config: FlashLoopConfig, signal: AbortSignal, fallbackStrcPrice?: number | null): Promise<FlashLoopHedgeOutcome> {
    return this.enqueue(() => this.runLeg({ positionId, role: 'hedge', targetQtyOverride: null, config, signal, fallbackStrcPrice, urgent: true }));
  }

  unwindShort(
    positionId: string,
    targetCloseQty: string,
    config: FlashLoopConfig,
    signal: AbortSignal,
    fallbackStrcPrice?: number | null,
    urgent = true,
    manual = false,
  ): Promise<FlashLoopHedgeOutcome> {
    const alreadyClosed = this.store.getPosition(positionId)?.unwoundHedgeQty ?? '0';
    return this.unwindTo(positionId, add(alreadyClosed, targetCloseQty), config, signal, fallbackStrcPrice, urgent, manual);
  }

  /** 同一减仓目标可由回执和恢复同时排队。先核对原单，再只消费尚未成交的差额。 */
  unwindTo(
    positionId: string, cumulativeQty: string, config: FlashLoopConfig, signal: AbortSignal,
    fallbackStrcPrice?: number | null, urgent = true, manual = false, sale?: { attemptsKey: string; verified: () => boolean },
  ): Promise<FlashLoopHedgeOutcome> {
    return this.enqueue(async () => {
      const prior = this.store.getPosition(positionId);
      if (prior?.mode === 'live' && prior.status !== 'closed') {
        const pending = this.store.listHedgesByPosition(positionId).filter(h => h.role === 'unwind' && (h.status === 'inflight' || h.status === 'unknown'));
        for (const hedge of pending) {
          const issue = this.accountIssue(prior);
          const result = issue ? null : await this.reconcileStoredHedge(hedge, signal);
          if (!result?.settled || signal.aborted) {
            const reason = issue ?? result?.reason ?? '原平空单尚未核清';
            if (!signal.aborted) this.escalateAttention(positionId, reason);
            return { ok: false, retryable: true, filledQty: '0', avgPrice: null, remainingQty: sub(cumulativeQty, prior.unwoundHedgeQty), attentionReason: reason };
          }
        }
      }
      const pos = this.store.getPosition(positionId);
      const remaining = pos ? sub(min(cumulativeQty, pos.hedgeQty), pos.unwoundHedgeQty) : '0';
      if (pos && cmp(remaining, '0') <= 0) return { ok: true, filledQty: '0', avgPrice: null, remainingQty: '0', attentionReason: null };
      return this.runLeg({ positionId, role: 'unwind', targetQtyOverride: remaining, config, signal, fallbackStrcPrice, urgent, manual, sale });
    });
  }

  private reconcileStoredHedge(hedge: FlashLoopHedgeRecord, signal: AbortSignal) {
    const orderReq: OrderRequest = {
      clientOrderId: hedge.clientOrderId, symbol: hedge.symbol, side: hedge.side, positionSide: 'short',
      quantity: hedge.qty, type: hedge.orderType === 'MARKET' ? 'market' : 'limit', limitPrice: hedge.limitPrice,
      timeInForce: hedge.orderType === 'LIMIT_GTX' ? 'gtx' : 'ioc', reduceOnly: hedge.reduceOnly,
    };
    return this.reconcileUnknownHedge(hedge, orderReq, hedge.positionId, signal, true);
  }

  withFlatAccountForArchive<T>(pos: FlashLoopPositionRecord, signal: AbortSignal, archive: (snapshot: AccountSnapshot) => T): Promise<T> {
    return this.enqueue(async () => {
      const issue = this.accountIssue(pos), key = this.accountKey();
      if (issue || !key || !this.binance || !this.binding) throw new ContractError(409, 'binance_account_mismatch', issue ?? '缺少原 Binance 账户');
      const ledger = this.readSelfLedger?.(key);
      if (ledger?.ledgerError || ledger?.hasUnknownBinding || this.store.listUnsettledHedges().some(h => h.mode === 'live' && (!h.binanceAccountKey || h.binanceAccountKey === key))) {
        throw new ContractError(409, 'unsettled_hedges', '同账户仍有归属或终态未核清的 STRC 委托');
      }
      let snap: AccountSnapshot | null;
      if (this.l205Coordinator) {
        const account = await this.l205Coordinator.verifyAccount({ engineId: 'flash_loop', binance: this.binance, binding: this.binding, signal,
          insideHedgeQueue: true, blockOnPeerUnsettled: true, allowAdlForUnwind: true, selfLedgerFallback: ledger });
        if (account.status !== 'ok') throw new ContractError(409, 'hedge_remaining', account.reason ?? '同账户 STRC 账本未核清');
        snap = account.accountSnapshot;
      } else {
        snap = await this.readBoundAccount(signal);
      }
      if (signal.aborted || !snap || snap.venue !== 'binance' || snap.accountId !== this.binding.accountId
        || !snap.positionModes[APYX_HEDGE_SYMBOL] || !Number.isFinite(snap.receivedAt)
        || this.now() - snap.receivedAt > STRC_MAX_STALE_MS || snap.receivedAt > this.now() + 10_000
        || snap.openOrders.some(o => o.symbol.toUpperCase() === APYX_HEDGE_SYMBOL)
        || snap.positions.some(p => p.symbol.toUpperCase() === APYX_HEDGE_SYMBOL && !isZero(p.quantity))) {
        throw new ContractError(409, 'hedge_remaining', '须在原 Binance 账户核实 STRC 长仓、空仓、普通委托及条件委托全为零；共仓差额不能单独归给该仓');
      }
      return archive(snap);
    });
  }

  recoverUnsettledHedges(signal: AbortSignal, positionId?: string): Promise<{ checked: number; settled: number; attentionIds: string[] }> {
    return this.enqueue(async () => {
      const unsettled = this.store.listUnsettledHedges().filter(h => positionId === undefined || h.positionId === positionId);
      const attentionIds: string[] = [];
      let settled = 0;
      const currentKey = hedgeAccountKey(this.binding);
      for (const hedge of unsettled) {
        if (signal.aborted) break;
        if (hedge.mode === 'observe') {
          try {
            this.store.updateHedge({ ...hedge, status: 'canceled', ackAt: this.now(), error: '重启清理未结观察对冲' });
            settled++;
          } catch (dbErr) {
            const reason = `重启清理观察对冲单 ${hedge.clientOrderId} 落库失败：${sanitizeFlashLoopError(dbErr)}`;
            this.log(reason);
            this.onHaltNeeded?.(reason, 'security');
            this.onAlert?.('apyx-fault', `【Apyx 循环贷数据库写失败】${reason}`);
            attentionIds.push(hedge.positionId);
          }
          continue;
        }
        const pos = this.store.getPosition(hedge.positionId);
        if (!pos) {
          try {
            this.store.updateHedge({ ...hedge, error: '关联循环贷仓位缺失，保留在途 Binance 委托待人工核对' });
          } catch (dbErr) {
            const reason = `重启标记缺仓对冲单 ${hedge.clientOrderId} 落库失败：${sanitizeFlashLoopError(dbErr)}`;
            this.log(reason);
            this.onHaltNeeded?.(reason, 'security');
            this.onAlert?.('apyx-fault', `【Apyx 循环贷数据库写失败】${reason}`);
          }
          attentionIds.push(hedge.positionId);
          continue;
        }
        if (!this.binance || !this.binding || !currentKey) {
          const reason = `重启发现未结实盘循环贷 STRC 对冲单 ${hedge.clientOrderId}，但 Binance 账户未装配`;
          if (pos.status !== 'attention' || pos.attentionReason !== reason) this.escalateAttention(pos.id, reason);
          attentionIds.push(pos.id);
          continue;
        }
        if (!hedge.binanceAccountKey || hedge.binanceAccountKey !== currentKey || pos.binanceAccountKey !== currentKey || pos.mode !== 'live') {
          const reason = `重启发现未结实盘循环贷 STRC 对冲单 ${hedge.clientOrderId} 缺少原账户绑定或与当前 Binance 账户不一致，须人工核对`;
          if (pos.status !== 'attention' || pos.attentionReason !== reason) this.escalateAttention(pos.id, reason);
          attentionIds.push(pos.id);
          continue;
        }
        const res = await this.reconcileStoredHedge(hedge, signal);
        if (signal.aborted) break;
        if (res.settled) {
          settled++;
        } else {
          const reason = res.reason ?? `重启核验 Binance 委托 ${hedge.clientOrderId} 未结清`;
          const preserveReason = pos.status === 'attention' && pos.attentionReason && this.store.getMeta(`late_open_sale:${pos.id}`);
          if (!preserveReason && (pos.status !== 'attention' || pos.attentionReason !== reason)) this.escalateAttention(pos.id, reason);
          attentionIds.push(pos.id);
        }
      }
      return { checked: unsettled.length, settled, attentionIds };
    });
  }

  private async runLeg(params: {
    positionId: string;
    role: FlashLoopHedgeRole;
    targetQtyOverride: string | null;
    config: FlashLoopConfig;
    signal: AbortSignal;
    fallbackStrcPrice?: number | null;
    urgent: boolean;
    manual?: boolean;
    sale?: { attemptsKey: string; verified: () => boolean };
  }): Promise<FlashLoopHedgeOutcome> {
    const { positionId, role, targetQtyOverride, config, signal, fallbackStrcPrice, urgent } = params;
    const pos = this.store.getPosition(positionId);
    if (!pos) {
      return { ok: false, filledQty: '0', avgPrice: null, remainingQty: '0', attentionReason: '循环贷持仓记录不存在' };
    }

    const hold = this.automaticLegHold(pos, role, params.manual);
    if (hold) return { ok: false, retryable: true, filledQty: '0', avgPrice: null, remainingQty: targetQtyOverride ?? '0', attentionReason: hold };

    const side: 'buy' | 'sell' = role === 'hedge' ? 'sell' : 'buy';
    const reduceOnly = role === 'unwind';
    const vaultRate18 = /^\d+$/.test(pos.entryVaultRate18) && BigInt(pos.entryVaultRate18) > 0n
      ? BigInt(pos.entryVaultRate18)
      : BigInt(Math.round(Math.max(1, pos.entryVaultRate) * 1e8)) * 10n ** 10n;

    if (pos.mode === 'observe') {
      const refStr = this.lastQuote
        ? (side === 'buy' ? this.lastQuote.ask : this.lastQuote.bid)
        : (fallbackStrcPrice && Number.isFinite(fallbackStrcPrice) && fallbackStrcPrice > 0 ? fallbackStrcPrice.toFixed(4) : '98.00');
      const step = this.cachedRules?.qtyStep ?? '0.01';
      const tick = this.cachedRules?.tickSize ?? '0.01';
      let targetQty = targetQtyOverride;
      if (targetQty === null) {
        const computed = computeApyUsdHedgeQty({
          apyQty18: BigInt(pos.collateralApyRaw),
          vaultRate18,
          effectiveAnchorCr: pos.entryAnchorCr,
          hedgeRatio: pos.hedgeRatio,
          strcRefPrice: refStr,
          qtyStep: step,
        });
        const delta = sub(computed.qty, pos.hedgeQty);
        targetQty = cmp(delta, '0') > 0 ? floorToStep(delta, step) : '0';
        this.store.updatePosition({ ...pos, targetHedgeQty: computed.qty, updatedAt: this.now() });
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
        remoteId: `obs-fl-${t}`,
        sentAt: t,
        ackAt: t,
        error: null,
        binanceAccountKey: null,
      }, t);
      return { ok: true, filledQty: sendQty, avgPrice: simAvg, remainingQty: '0', attentionReason: null };
    }

    if (signal.aborted) {
      return { ok: false, filledQty: '0', avgPrice: null, remainingQty: targetQtyOverride ?? '0', attentionReason: null };
    }

    const currentAccKey = hedgeAccountKey(this.binding);
    if (!this.binance || !this.binding || !currentAccKey) {
      const reason = '未配置 Binance 执行账户，无法执行循环贷 STRCUSDT 对冲/平空';
      this.escalateAttention(positionId, reason);
      return { ok: false, filledQty: '0', avgPrice: null, remainingQty: targetQtyOverride ?? '0', attentionReason: reason };
    }

    let preCheck: HedgePreflight;
    try {
      preCheck = await this.runPreflightWithRetry(() => this.verifyBeforeSend(pos, role, signal), signal);
    } catch (error) {
      if (signal.aborted) {
        return { ok: false, filledQty: '0', avgPrice: null, remainingQty: targetQtyOverride ?? '0', attentionReason: null };
      }
      const reason = `Binance 发单前账户与仓位核验未通过：${sanitizeFlashLoopError(error)}`;
      return this.handlePreflightFailure(positionId, pos, role, reason, error, targetQtyOverride ?? '0', !!params.sale);
    }
    if (signal.aborted) {
      return { ok: false, filledQty: '0', avgPrice: null, remainingQty: targetQtyOverride ?? '0', attentionReason: null };
    }

    let rules: FlashLoopStrcRules;
    try {
      rules = await this.runPreflightWithRetry(() => this.readRules(signal), signal);
    } catch (error) {
      if (signal.aborted) {
        return { ok: false, filledQty: '0', avgPrice: null, remainingQty: targetQtyOverride ?? '0', attentionReason: null };
      }
      const reason = `读取 Binance STRCUSDT 规则失败：${sanitizeFlashLoopError(error)}`;
      return this.handlePreflightFailure(positionId, pos, role, reason, error, targetQtyOverride ?? '0', !!params.sale);
    }
    if (signal.aborted) {
      return { ok: false, filledQty: '0', avgPrice: null, remainingQty: targetQtyOverride ?? '0', attentionReason: null };
    }

    let book: { bid: string; ask: string; spreadBps: number; receivedAt: number };
    try {
      book = await this.runPreflightWithRetry(() => this.readBook(signal, STRC_MAX_STALE_MS), signal);
    } catch (error) {
      if (signal.aborted) {
        return { ok: false, filledQty: '0', avgPrice: null, remainingQty: targetQtyOverride ?? '0', attentionReason: null };
      }
      const reason = `读取新鲜 Binance STRCUSDT 盘口失败：${sanitizeFlashLoopError(error)}`;
      return this.handlePreflightFailure(positionId, pos, role, reason, error, targetQtyOverride ?? '0', !!params.sale);
    }
    if (signal.aborted) {
      return { ok: false, filledQty: '0', avgPrice: null, remainingQty: targetQtyOverride ?? '0', attentionReason: null };
    }

    let desiredQty: string;
    if (role === 'hedge') {
      const computed = computeApyUsdHedgeQty({
        apyQty18: BigInt(pos.collateralApyRaw),
        vaultRate18,
        effectiveAnchorCr: pos.entryAnchorCr,
        hedgeRatio: pos.hedgeRatio,
        strcRefPrice: book.bid,
        qtyStep: rules.qtyStep,
      });
      const updatedTarget = cmp(computed.qty, pos.targetHedgeQty) > 0 ? computed.qty : pos.targetHedgeQty;
      if (updatedTarget !== pos.targetHedgeQty) {
        try {
          const current = this.store.getPosition(pos.id);
          const hold = current && this.automaticLegHold(current, role, params.manual);
          if (!current || hold) return { ok: false, retryable: true, filledQty: '0', avgPrice: null, remainingQty: '0', attentionReason: hold };
          this.store.updatePosition({ ...current, targetHedgeQty: updatedTarget, updatedAt: this.now() });
        } catch (dbErr) {
          const reason = `更新循环贷持仓 ${positionId.slice(0, 8)} 目标对冲量（${updatedTarget}）落库失败，立即停机防裸仓：${sanitizeFlashLoopError(dbErr)}`;
          this.log(reason);
          this.onHaltNeeded?.(reason, 'security');
          this.onAlert?.('apyx-fault', `【Apyx 循环贷数据库写失败】${reason}`);
          return { ok: false, filledQty: '0', avgPrice: null, remainingQty: targetQtyOverride ?? '0', attentionReason: reason };
        }
      }
      const gap = sub(updatedTarget, pos.hedgeQty);
      desiredQty = cmp(gap, '0') > 0 ? floorToStep(gap, rules.qtyStep) : '0';
      if (!isZero(desiredQty) && cmp(desiredQty, rules.minQty) >= 0) {
        const hedgeNotionalUsd = Number(mul(desiredQty, book.bid));
        try {
          const margin = await this.runPreflightWithRetry(
            () => this.checkOpenMarginPreflight(hedgeNotionalUsd, signal),
            signal,
          );
          if (signal.aborted) {
            return { ok: false, filledQty: '0', avgPrice: null, remainingQty: desiredQty, attentionReason: null };
          }
          if (!margin.ok) {
            const reason = margin.reason ?? 'Binance 保证金或强平距离预检未通过，拒绝开空';
            this.escalateAttention(positionId, reason);
            return { ok: false, filledQty: '0', avgPrice: null, remainingQty: desiredQty, attentionReason: reason };
          }
        } catch (error) {
          if (signal.aborted) {
            return { ok: false, filledQty: '0', avgPrice: null, remainingQty: desiredQty, attentionReason: null };
          }
          const reason = `Binance 保证金与强平距离预检失败：${sanitizeFlashLoopError(error)}`;
          return this.handlePreflightFailure(positionId, pos, role, reason, error, desiredQty);
        }
      }
      this.transientPreflightFailures.delete(positionId);
    } else {
      const netOpenShort = sub(pos.hedgeQty, pos.unwoundHedgeQty);
      const rawTarget = targetQtyOverride ?? netOpenShort;
      let capped = cmp(rawTarget, netOpenShort) > 0 ? netOpenShort : rawTarget;
      // P0 #1 / P1-13：统一采用协调器安全平空上限 max(0, remoteShort - otherOwnNetShort)，严禁占用 CoW 或同引擎其他活跃仓位空单
      if (preCheck.maxCloseableRemoteShort !== null && cmp(capped, preCheck.maxCloseableRemoteShort) > 0) {
        capped = preCheck.maxCloseableRemoteShort;
      }
      desiredQty = cmp(capped, '0') > 0 ? floorToStep(capped, rules.qtyStep) : '0';
    }

    if (isZero(desiredQty) || cmp(desiredQty, rules.minQty) < 0) {
      if (role === 'hedge' && isZero(pos.hedgeQty)) {
        const reason = `折算 STRCUSDT 对冲量（${desiredQty}）低于最小下单量 ${rules.minQty}，仓位未对冲已转人工核对并停机`;
        this.escalateAttention(positionId, reason);
        return { ok: false, filledQty: '0', avgPrice: null, remainingQty: desiredQty, attentionReason: reason };
      }
      if (role === 'unwind' && preCheck.adlReason) {
        this.escalateAttention(positionId, `${preCheck.adlReason}（远端已无可平空仓）`);
        return { ok: false, filledQty: '0', avgPrice: null, remainingQty: '0', attentionReason: preCheck.adlReason };
      }
      return { ok: true, filledQty: '0', avgPrice: null, remainingQty: desiredQty, attentionReason: null };
    }

    // S5：大额对冲（>$10k）自动按深度切片（3–5 笔）降低盘口冲击
    const estNotional = Number(mul(desiredQty, side === 'buy' ? book.ask : book.bid));
    const sliceCount = estNotional > HEDGE_SLICE_THRESHOLD_USD
      ? Math.min(HEDGE_MAX_SLICES, Math.max(3, Math.ceil(estNotional / HEDGE_SLICE_TARGET_USD)))
      : 1;
    const perSliceCapQty = sliceCount > 1
      ? floorToStep((Number(desiredQty) / sliceCount).toFixed(8), rules.qtyStep)
      : null;

    const baseMaxAttempts = role === 'unwind' ? MAX_UNWIND_ATTEMPTS : MAX_HEDGE_ATTEMPTS;
    const budget = { lastAttempt: 0, limit: baseMaxAttempts + sliceCount - 1, orders: [] as string[] };
    if (params.sale) {
      const saved = this.store.getMeta(params.sale.attemptsKey);
      if (saved !== null) {
        try {
          const old = JSON.parse(saved) as typeof budget;
          if (!Number.isInteger(old.limit) || old.limit < baseMaxAttempts || old.limit > baseMaxAttempts + HEDGE_MAX_SLICES - 1
            || !Number.isInteger(old.lastAttempt) || old.lastAttempt < 1 || old.lastAttempt > old.limit || !Array.isArray(old.orders)
            || !old.orders.length || old.orders.length > old.lastAttempt || new Set(old.orders).size !== old.orders.length
            || !old.orders.every(id => typeof id === 'string' && id.length > 0)) throw new Error();
          Object.assign(budget, old);
        } catch {
          return { ok: false, filledQty: '0', avgPrice: null, remainingQty: desiredQty, attentionReason: '本次撤押的原委托登记无法核清，须人工核对' };
        }
      }
    }
    const maxAttempts = budget.limit;
    let remaining = desiredQty;
    let totalFilled = '0';
    let totalAvg: string | null = null;
    let lastError: string | null = null;
    let failedAttempts = 0;
    let adlReason: string | null = preCheck.adlReason;
    let adlClamped = false;

    for (let attempt = budget.lastAttempt + 1; attempt <= maxAttempts; attempt++) {
      if (signal.aborted) {
        return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: null };
      }
      if (isZero(remaining) || cmp(remaining, rules.minQty) < 0) break;
      if (params.sale && budget.orders.length) {
        // 额外切片次数只供有成交的减仓使用。重启后仍按这笔撤押的原单终态计数。
        const orders = budget.orders.map(id => this.store.getHedge(id));
        if (orders.some(h => !h || h.positionId !== positionId || h.role !== 'unwind' || h.binanceAccountKey !== currentAccKey)) {
          lastError = '本次撤押的已登记 STRC 委托归属不明，须人工核对';
          break;
        }
        if (orders.some(h => h!.status === 'unknown' || h!.status === 'inflight')) {
          return { ok: false, retryable: true, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: '本次撤押的原委托尚未核清' };
        }
        if (orders.filter(h => isZero(h!.filledQty)).length >= MAX_UNWIND_ATTEMPTS) {
          lastError = `本次撤押已有 ${MAX_UNWIND_ATTEMPTS} 笔平空委托终态零成交，须人工核对`;
          break;
        }
      }

      if (attempt > 1) {
        try {
          book = await this.readBook(signal, STRC_MAX_STALE_MS);
        } catch (error) {
          if (signal.aborted) {
            return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: null };
          }
          lastError = `重读 Binance STRCUSDT 盘口失败：${sanitizeFlashLoopError(error)}`;
          if (params.sale && isTransientBinanceReadError(error)) {
            return { ok: false, retryable: true, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: null };
          }
          failedAttempts++;
          if (attempt < maxAttempts) await this.sleep(500, signal);
          if (signal.aborted) {
            return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: null };
          }
          continue;
        }
        // P1 #4（L091/L205，对齐 CoW hedger.ts）：减险平空跨切片、GTX 等待后或重试前必须重新核验远端空仓与安全上限，
        // 防止中途发生 ADL / 外部减仓后继续平空越权吃掉兄弟 CoW 引擎或同引擎他仓空单！
        const freshPos = this.store.getPosition(positionId);
        if (!freshPos || freshPos.status === 'closed') break;
        if (role === 'unwind' || !currentStrcSnapshot(preCheck.accountReceivedAt, this.now(), STRC_MAX_STALE_MS)) {
          try {
            preCheck = await this.runPreflightWithRetry(() => this.verifyBeforeSend(freshPos, role, signal), signal);
          } catch (error) {
            if (signal.aborted) {
              return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: null };
            }
            const reason = `Binance ${role === 'unwind' ? '减险平空' : '开空对冲'}第 ${attempt} 轮复验未通过：${sanitizeFlashLoopError(error)}`;
            if (error instanceof ApyxPeerOrderPendingError || params.sale && isTransientBinanceReadError(error)) {
              return { ok: false, retryable: true, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: null };
            }
            this.escalateAttention(positionId, reason);
            return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: reason };
          }
          if (signal.aborted) {
            return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: null };
          }
        }
        if (role === 'unwind') {
          if (preCheck.adlReason) adlReason = preCheck.adlReason;
          const freshNetShort = sub(freshPos.hedgeQty, freshPos.unwoundHedgeQty);
          if (cmp(remaining, freshNetShort) > 0) {
            remaining = cmp(freshNetShort, '0') > 0 ? floorToStep(freshNetShort, rules.qtyStep) : '0';
          }
          if (preCheck.maxCloseableRemoteShort !== null && cmp(remaining, preCheck.maxCloseableRemoteShort) > 0) {
            const prevRem = remaining;
            remaining = cmp(preCheck.maxCloseableRemoteShort, '0') > 0
              ? floorToStep(preCheck.maxCloseableRemoteShort, rules.qtyStep)
              : '0';
            adlClamped = true;
            this.log(`减险平空第 ${attempt} 轮复验触发安全上限钳制：剩余 ${prevRem} → ${remaining}（保护同账户兄弟引擎/他仓空单）`);
          }
          if (isZero(remaining) || cmp(remaining, rules.minQty) < 0) {
            if (adlReason || adlClamped) {
              const reason = `${adlReason ?? '远端可平空仓在切片/等待间缩水'}（第 ${attempt} 轮复验后可平余量不足最小下单量 ${rules.minQty}，已停止平空防越权占用他仓）`;
              this.escalateAttention(positionId, reason);
              return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: '0', attentionReason: reason };
            }
            break;
          }
        }
      }

      const refPrice = side === 'buy' ? book.ask : book.bid;
      const isFinalAttempt = attempt === maxAttempts || failedAttempts >= baseMaxAttempts - 1;
      const tryGtxMaker = role === 'unwind'
        && !urgent
        && attempt === 1
        && this.binance.capabilities.postOnly === true
        && this.binance.capabilities.cancelable !== false
        && book.spreadBps >= 3;
      const useMarket = !tryGtxMaker && (
        role === 'hedge'
          ? (failedAttempts >= MAX_HEDGE_ATTEMPTS - 1 || (sliceCount === 1 && attempt === MAX_HEDGE_ATTEMPTS))
          : (failedAttempts >= 3 || (sliceCount === 1 && attempt >= 4))
      );
      const capQty = useMarket ? rules.maxMarketQty : rules.maxQty;
      let targetSend = min(remaining, capQty);
      if (perSliceCapQty && !isZero(perSliceCapQty) && cmp(perSliceCapQty, rules.minQty) >= 0 && !isFinalAttempt && cmp(targetSend, perSliceCapQty) > 0) {
        targetSend = perSliceCapQty;
      }
      const sendQty = floorToStep(targetSend, rules.qtyStep);
      if (isZero(sendQty) || cmp(sendQty, rules.minQty) < 0) break;

      if (!reduceOnly && cmp(mul(sendQty, refPrice), rules.minNotional) < 0) {
        lastError = `剩余对冲名义低于 Binance 最小下单额 ${rules.minNotional}`;
        break;
      }

      // L084 / P1-13 / P2 #5（对齐 CoW hedger.ts）：减险 reduceOnly 常规上限 max(hedgeMaxSpreadBps*2, 250) 默认 500 bps；
      // 终轮宽限价 IOC 应急上限按 min(1000, max(normal*2, 500)) 默认达硬顶 1000 bps（注入 finalUnwindMaxSpreadBps 可覆盖收紧），超限拒单并发 apyx-fault 告警转 attention！
      let forceWideLimitIoc = false;
      const normalUnwindSpreadLimit = Math.max(config.hedgeMaxSpreadBps * 2, 250);
      const finalUnwindSpreadLimit = this.finalUnwindMaxSpreadBps !== undefined
        ? Math.min(FLASH_LOOP_FINAL_UNWIND_HARD_MAX_SPREAD_BPS, Math.max(normalUnwindSpreadLimit, this.finalUnwindMaxSpreadBps))
        : Math.min(FLASH_LOOP_FINAL_UNWIND_HARD_MAX_SPREAD_BPS, Math.max(normalUnwindSpreadLimit * 2, FLASH_LOOP_FINAL_UNWIND_DEFAULT_MAX_SPREAD_BPS));
      if (useMarket) {
        const spreadLimit = role === 'unwind' ? normalUnwindSpreadLimit : config.hedgeMaxSpreadBps;
        if (book.spreadBps >= spreadLimit) {
          if (role === 'unwind' && isFinalAttempt) {
            if (book.spreadBps >= finalUnwindSpreadLimit) {
              const rejectMsg = `Binance STRCUSDT 减险平空终轮盘口点差过大（${book.spreadBps.toFixed(1)} bps >= 应急上限 ${finalUnwindSpreadLimit} bps），拒绝扫单并转人工介入`;
              this.log(rejectMsg);
              this.onAlert?.('apyx-fault', `【Apyx 循环贷 STRC 极端点差拒单】${rejectMsg}`);
              lastError = rejectMsg;
              failedAttempts++;
              break;
            }
            forceWideLimitIoc = true;
            const warnMsg = `Binance STRCUSDT 减险终轮在应急点差保护带内放宽执行（当前 ${book.spreadBps.toFixed(1)} bps，常规上限 ${spreadLimit} bps，应急上限 ${finalUnwindSpreadLimit} bps），启用 L084 宽限价 IOC 平空`;
            this.log(warnMsg);
            this.onAlert?.('apyx-fault', `【Apyx 循环贷 STRC 宽点差应急平空】${warnMsg}`);
          } else {
            lastError = `Binance STRCUSDT 盘口点差过大（${book.spreadBps.toFixed(1)} bps >= ${spreadLimit} bps），拒绝市价兜底`;
            failedAttempts++;
            if (attempt < maxAttempts) await this.sleep(800, signal);
            if (signal.aborted) {
              return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: null };
            }
            continue;
          }
        }
      }

      const effectiveMarket = useMarket && !forceWideLimitIoc;
      const slipBps = forceWideLimitIoc
        ? Math.min(finalUnwindSpreadLimit, Math.max(250, Math.ceil(book.spreadBps) + 50))
        : failedAttempts === 0 ? 50 : failedAttempts === 1 ? 120 : 250;
      const limitPrice = effectiveMarket
        ? null
        : tryGtxMaker
          ? priceAtOffsetBps(book.bid, 0, rules.tickSize, 'floor')
          : priceAtOffsetBps(refPrice, side === 'buy' ? slipBps : -slipBps, rules.tickSize, side === 'buy' ? 'ceil' : 'floor');
      const clientOrderId = makeClientOrderId(role, attempt);
      const orderReq: OrderRequest = {
        clientOrderId,
        symbol: APYX_HEDGE_SYMBOL,
        side,
        positionSide: 'short',
        quantity: sendQty,
        type: effectiveMarket ? 'market' : 'limit',
        limitPrice,
        timeInForce: tryGtxMaker ? 'gtx' : 'ioc',
        reduceOnly,
      };
      const rec: FlashLoopHedgeInsert = {
        clientOrderId,
        positionId,
        mode: 'live',
        role,
        attempt,
        symbol: APYX_HEDGE_SYMBOL,
        side,
        positionSide: 'short',
        reduceOnly,
        orderType: effectiveMarket ? 'MARKET' : (tryGtxMaker ? 'LIMIT_GTX' : 'LIMIT_IOC'),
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
        binanceAccountKey: currentAccKey,
      };

      let persisted = false;
      let holdAtSend: string | null = null;
      let report: OrderReport | null = null;
      let placeError: unknown = null;

      try {
        report = await this.binance.place(this.binding, orderReq, {
          signal,
          expectedAssetClass: 'equity',
          beforeSend: () => {
            const current = this.store.getPosition(positionId);
            holdAtSend = current ? this.automaticLegHold(current, role, params.manual) : '循环贷持仓记录不存在';
            if (params.sale && !params.sale.verified()) holdAtSend = '原仓减仓回执或抵押分摊已变，等待核对';
            if (holdAtSend) throw new Error(holdAtSend);
            const now = this.now();
            if (!currentStrcSnapshot(book.receivedAt, now, STRC_MAX_STALE_MS)) throw new Error('发单前 STRC 盘口已过期，须刷新后重试');
            if (!currentStrcSnapshot(preCheck.accountReceivedAt, now, STRC_MAX_STALE_MS)) throw new Error('发单前 STRC 账户快照已过期，须重新核对');
            rec.sentAt = now;
            const nextLastAttempt = params.sale ? Math.max(budget.lastAttempt, attempt) : budget.lastAttempt;
            const nextOrders = params.sale && !budget.orders.includes(clientOrderId)
              ? [...budget.orders, clientOrderId]
              : budget.orders;
            this.store.tx(() => {
              this.store.upsertHedgeInflight(rec);
              if (params.sale) {
                this.store.setMeta(params.sale.attemptsKey, JSON.stringify({
                  ...budget,
                  lastAttempt: nextLastAttempt,
                  orders: nextOrders,
                }));
              }
            });
            if (params.sale) {
              budget.lastAttempt = nextLastAttempt;
              budget.orders = nextOrders;
            }
            persisted = true;
          },
        });
      } catch (error) {
        placeError = error;
      }

      if (holdAtSend && !persisted) return { ok: false, retryable: true, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: holdAtSend };
      if (report !== null) {
        // S5 / P2（docs/apyx.md:571）：非紧急 BBO GTX Maker 若挂在盘口未立刻终结，先落盘静置单并等待 2s；
        // 即使等待期 signal 已中止，仍须以独立 3s AbortController 尽责撤单，严禁留滞留挂单在盘口！
        if (tryGtxMaker && !report.terminal && this.binance.cancel) {
          const restAt = this.now();
          const restFilled = report.filledQuantity;
          const restAvg = report.averagePrice;
          const restFee = !isZero(restFilled) && restAvg
            ? Number((Number(mul(restFilled, restAvg)) * BINANCE_TAKER_FEE_RATE).toFixed(4))
            : null;
          try {
            const restSaved = this.store.saveHedgeAndAccruePosition({
              ...rec,
              filledQty: restFilled,
              avgPrice: restAvg,
              feeUsd: restFee,
              status: 'unknown',
              remoteId: report.remoteId,
              ackAt: restAt,
              error: waitingGtxReceipt,
            }, restAt);
            if (!isZero(restSaved.deltaQty) && restAvg) {
              totalAvg = weightedAvg(totalFilled, totalAvg, restSaved.deltaQty, restAvg);
              totalFilled = add(totalFilled, restSaved.deltaQty);
              remaining = floorToStep(sub(remaining, restSaved.deltaQty), rules.qtyStep);
            }
          } catch (dbErr) {
            const reason = `Binance GTX 挂单回执（${clientOrderId}）落库失败，立即停机防重复发单：${sanitizeFlashLoopError(dbErr)}`;
            this.log(reason);
            this.onHaltNeeded?.(reason, 'security');
            this.onAlert?.('apyx-fault', `【Apyx 循环贷数据库写失败】${reason}`);
            const cancelCtrl = new AbortController();
            const cancelTimer = setTimeout(
              () => cancelCtrl.abort(new DOMException('GTX 落库失败尽责撤单超时', 'TimeoutError')),
              GTX_CANCEL_TIMEOUT_MS,
            );
            cancelTimer.unref?.();
            try {
              await this.binance.cancel(this.binding, orderReq, {
                beforeSend: () => {},
                signal: cancelCtrl.signal,
                remoteId: report.remoteId,
                expectedAssetClass: 'equity',
              });
            } catch { /* 尽责撤单失败已停机告警 */ } finally {
              clearTimeout(cancelTimer);
            }
            return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: reason };
          }
          await this.sleep(GTX_MAKER_WAIT_MS, signal);
          const cancelCtrl = new AbortController();
          const cancelTimer = setTimeout(
            () => cancelCtrl.abort(new DOMException('GTX Maker 撤单超时', 'TimeoutError')),
            GTX_CANCEL_TIMEOUT_MS,
          );
          cancelTimer.unref?.();
          try {
            const cancelReport = await this.binance.cancel(this.binding, orderReq, {
              beforeSend: () => {},
              signal: cancelCtrl.signal,
              remoteId: report.remoteId,
              expectedAssetClass: 'equity',
            });
            if (cancelReport) report = cancelReport;
          } catch {
            // 撤单失败交由下方非终态查证或冷启动恢复闭环处理
          } finally {
            clearTimeout(cancelTimer);
          }
          if (signal.aborted && !report.terminal) {
            return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: null };
          }
        }

        const ackAt = this.now();
        const filled = report.filledQuantity;
        const avg = report.averagePrice;
        const feeUsd = !isZero(filled) && avg ? Number((Number(mul(filled, avg)) * BINANCE_TAKER_FEE_RATE).toFixed(4)) : null;

        if (!report.terminal) {
          let saved: { hedge: FlashLoopHedgeRecord; deltaQty: string };
          try {
            saved = this.store.saveHedgeAndAccruePosition({
              ...rec,
              filledQty: filled,
              avgPrice: avg,
              feeUsd,
              status: 'unknown',
              remoteId: report.remoteId,
              ackAt,
              error: workingHedgeReceipt,
            }, ackAt);
          } catch (dbErr) {
            const reason = `Binance 非终态回执（${clientOrderId}）落库失败，立即停机防重复发单：${sanitizeFlashLoopError(dbErr)}`;
            this.log(reason);
            this.onHaltNeeded?.(reason, 'security');
            this.onAlert?.('apyx-fault', `【Apyx 循环贷数据库写失败】${reason}`);
            return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: reason };
          }
          if (!isZero(saved.deltaQty) && avg) {
            totalAvg = weightedAvg(totalFilled, totalAvg, saved.deltaQty, avg);
            totalFilled = add(totalFilled, saved.deltaQty);
            remaining = floorToStep(sub(remaining, saved.deltaQty), rules.qtyStep);
          }
          const recov = await this.reconcileUnknownHedge(saved.hedge, orderReq, positionId, signal, false, true);
          if (signal.aborted) {
            return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: null };
          }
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
          if (isZero(saved.deltaQty) && isZero(recov.deltaQty)) failedAttempts++;
          continue;
        }

        const status: FlashLoopHedgeRecord['status'] =
          report.status === 'filled' ? 'filled'
            : !isZero(filled) ? 'partial'
              : report.status === 'rejected' ? 'rejected'
                : 'canceled';
        let saved: { hedge: FlashLoopHedgeRecord; deltaQty: string };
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
          const reason = `Binance 成交回执（${clientOrderId}）落库失败，立即停机防重复对冲：${sanitizeFlashLoopError(dbErr)}`;
          this.log(reason);
          this.onHaltNeeded?.(reason, 'security');
          this.onAlert?.('apyx-fault', `【Apyx 循环贷数据库写失败】${reason}`);
          return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: reason };
        }
        if (saved.hedge.status === 'unknown') {
          const reason = saved.hedge.error!;
          this.escalateAttention(positionId, reason);
          return { ok: false, retryable: true, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: reason };
        }
        if (!isZero(saved.deltaQty) && avg) {
          totalAvg = weightedAvg(totalFilled, totalAvg, saved.deltaQty, avg);
          totalFilled = add(totalFilled, saved.deltaQty);
          remaining = floorToStep(sub(remaining, saved.deltaQty), rules.qtyStep);
          if (signal.aborted) {
            return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: null };
          }
          if (sliceCount > 1 && cmp(remaining, rules.minQty) >= 0 && attempt < maxAttempts) {
            await this.sleep(300, signal);
          }
        } else {
          if (signal.aborted) {
            return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: null };
          }
          if (!tryGtxMaker) {
            failedAttempts++;
          }
        }
      } else {
        const errAt = this.now();
        const msg = sanitizeFlashLoopError(placeError);
        lastError = msg;

        if (!persisted) {
          if (signal.aborted) {
            return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: null };
          }
          const reason = `对冲单未发出即中止：${msg}`;
          this.escalateAttention(positionId, reason);
          return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: reason };
        }

        const unacceptedOriginal = this.rejectedWithoutAcceptance(placeError, clientOrderId);
        if (unacceptedOriginal) {
          let rejectedOk = false;
          try {
            rejectedOk = this.store.rejectUncreatedHedge({
              ...unacceptedOriginal,
              status: 'rejected',
              ackAt: errAt,
              error: msg,
            });
          } catch (dbErr) {
            const reason = `对冲单 ${clientOrderId}（持仓 ${positionId.slice(0, 8)}）拒单状态落库失败：${sanitizeFlashLoopError(dbErr)}`;
            this.log(reason);
            this.onHaltNeeded?.(reason, 'security');
            this.onAlert?.('apyx-fault', `【Apyx 循环贷数据库写失败】${reason}`);
            return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: reason };
          }
          if (rejectedOk) {
            if (signal.aborted) {
              return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: null };
            }
            if (!tryGtxMaker) failedAttempts++;
            if (attempt < maxAttempts) await this.sleep(300, signal);
            if (signal.aborted) {
              return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: null };
            }
            continue;
          }
        }

        // P1-D6（对齐 hedger.ts:1441-1482）：非紧急 LIMIT_GTX 平空单落盘后遇 signal.aborted（非确定未受理），用独立超时 AbortController 尽责撤单防留置活单
        if (tryGtxMaker && signal.aborted) {
          const current = this.store.getHedge(clientOrderId) ?? { ...rec, binanceAccountKey: currentAccKey };
          let canceledTerminal: OrderReport | null = null;
          if (typeof this.binance.cancel === 'function') {
            const cancelCtrl = new AbortController();
            const cancelTimer = setTimeout(
              () => cancelCtrl.abort(new DOMException('GTX Maker 中止尽责撤单超时', 'TimeoutError')),
              GTX_CANCEL_TIMEOUT_MS,
            );
            cancelTimer.unref?.();
            try {
              canceledTerminal = await this.binance.cancel(this.binding, orderReq, {
                beforeSend: () => {},
                signal: cancelCtrl.signal,
                remoteId: current.remoteId,
                expectedAssetClass: 'equity',
              });
            } catch { /* 撤单失败保持 unknown 待后续恢复核对 */ } finally {
              clearTimeout(cancelTimer);
            }
          }
          if (canceledTerminal?.terminal) {
            const cAt = this.now();
            const cFilled = canceledTerminal.filledQuantity;
            const cAvg = canceledTerminal.averagePrice ?? current.avgPrice;
            const cFee = !isZero(cFilled) && cAvg
              ? Number((Number(mul(cFilled, cAvg)) * BINANCE_TAKER_FEE_RATE).toFixed(4))
              : current.feeUsd;
            const cStatus: FlashLoopHedgeRecord['status'] =
              canceledTerminal.status === 'filled' ? 'filled'
                : !isZero(cFilled) ? 'partial'
                  : canceledTerminal.status === 'rejected' ? 'rejected'
                    : 'canceled';
            const latestCurrent = this.store.getHedge(clientOrderId) ?? current;
            try {
              const saved = this.store.saveHedgeAndAccruePosition({
                ...latestCurrent,
                filledQty: cFilled,
                avgPrice: cAvg,
                feeUsd: cFee,
                status: cStatus,
                remoteId: canceledTerminal.remoteId ?? latestCurrent.remoteId,
                ackAt: cAt,
                error: null,
              }, cAt);
              if (!isZero(saved.deltaQty) && cAvg) {
                totalAvg = weightedAvg(totalFilled, totalAvg, saved.deltaQty, cAvg);
                totalFilled = add(totalFilled, saved.deltaQty);
                remaining = floorToStep(sub(remaining, saved.deltaQty), rules.qtyStep);
              }
            } catch (dbErr) {
              const reason = `GTX 中止撤单终态（${clientOrderId}）落库失败，立即停机防重复发单：${sanitizeFlashLoopError(dbErr)}`;
              this.log(reason);
              this.onHaltNeeded?.(reason, 'security');
              this.onAlert?.('apyx-fault', `【Apyx 循环贷数据库写失败】${reason}`);
              return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: reason };
            }
          } else {
            try {
              this.markHedgeUnknown(clientOrderId, msg, errAt);
            } catch (dbErr) {
              const reason = `GTX 中止转 unknown（${clientOrderId}）落库失败：${sanitizeFlashLoopError(dbErr)}`;
              this.log(reason);
              this.onHaltNeeded?.(reason, 'security');
              this.onAlert?.('apyx-fault', `【Apyx 循环贷数据库写失败】${reason}`);
              return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: reason };
            }
          }
          return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: null };
        }

        let unknownRec: FlashLoopHedgeRecord;
        try {
          unknownRec = this.markHedgeUnknown(clientOrderId, msg, errAt);
        } catch (dbErr) {
          const reason = `对冲单 ${clientOrderId}（持仓 ${positionId.slice(0, 8)}）未知态落库失败：${sanitizeFlashLoopError(dbErr)}`;
          this.log(reason);
          this.onHaltNeeded?.(reason, 'security');
          this.onAlert?.('apyx-fault', `【Apyx 循环贷数据库写失败】${reason}`);
          return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: reason };
        }
        const recov = await this.reconcileUnknownHedge(unknownRec, orderReq, positionId, signal, false, false);
        if (signal.aborted) {
          return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: null };
        }
        if (!recov.settled) {
          const reason = recov.reason ?? `Binance 委托 ${clientOrderId} 结果未知且查证未结清`;
          this.escalateAttention(positionId, reason);
          return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: reason };
        }
        if (!isZero(recov.deltaQty) && recov.avgPrice) {
          totalAvg = weightedAvg(totalFilled, totalAvg, recov.deltaQty, recov.avgPrice);
          totalFilled = add(totalFilled, recov.deltaQty);
          remaining = floorToStep(sub(remaining, recov.deltaQty), rules.qtyStep);
        } else {
          failedAttempts++;
        }
      }
    }

    if (signal.aborted) {
      return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: remaining, attentionReason: null };
    }

    const finalRemaining = cmp(remaining, '0') > 0 ? remaining : '0';
    const remUsd = Number(finalRemaining) * Number(book.ask);
    const latestPos = this.store.getPosition(positionId);
    const hasAnyHedge = latestPos ? !isZero(latestPos.hedgeQty) : !isZero(totalFilled);
    const ok = role === 'unwind'
      ? (isZero(finalRemaining) || cmp(finalRemaining, rules.minQty) < 0)
      : ((isZero(finalRemaining) || cmp(finalRemaining, rules.minQty) < 0 || remUsd < 15) && hasAnyHedge);
    if (!ok) {
      const reason = lastError ?? `Binance STRCUSDT ${role === 'hedge' ? '开空对冲' : '平空减仓'}后仍剩余 ${finalRemaining}（约 $${remUsd.toFixed(1)}）`;
      this.escalateAttention(positionId, reason);
      return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: finalRemaining, attentionReason: reason };
    }
    if (role === 'unwind' && (adlReason || adlClamped)) {
      const msg = adlReason ?? '减险平空切片/重试复验触发远端安全上限钳制';
      this.escalateAttention(positionId, `${msg}（已按远端实际可平空仓平清剩余敞口，请人工核对归档）`);
      return { ok: false, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: finalRemaining, attentionReason: msg };
    }
    return { ok: true, filledQty: totalFilled, avgPrice: totalAvg, remainingQty: finalRemaining, attentionReason: null };
  }

  private async reconcileUnknownHedge(
    hedge: FlashLoopHedgeRecord,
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
    let current = this.store.getHedge(hedge.clientOrderId) ?? hedge;
    if (!signal.aborted) {
      try {
        await this.readBoundAccount(signal);
        current = this.store.getHedge(hedge.clientOrderId) ?? current;
      } catch (error) {
        return { settled: false, filledQty: current.filledQty, deltaQty: '0', avgPrice: current.avgPrice, feeUsd: current.feeUsd ?? 0,
          reason: `原 Binance 账户现场核对失败：${sanitizeFlashLoopError(error)}` };
      }
    }
    let sawWorkingOrder = initialSawWorking || hasWorkingHedgeEvidence(current);
    let consecutiveNotFound = 0;
    let totalDelta = '0';
    let lastAvg = current.avgPrice;
    let paddedValidity = false;

    for (let idx = 0; idx < delays.length; idx++) {
      const delay = delays[idx]!;
      if (signal.aborted) break;
      if (delay > 0) await this.sleep(delay, signal);
      if (signal.aborted) break;
      current = this.store.getHedge(hedge.clientOrderId) ?? current;
      if (hasWorkingHedgeEvidence(current)) sawWorkingOrder = true;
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
              const verify = await this.verifyZeroImpactOnAccount(current, positionId, signal);
              if (signal.aborted) break;
              current = this.store.getHedge(hedge.clientOrderId) ?? current;
              if (hasWorkingHedgeEvidence(current)) {
                sawWorkingOrder = true;
                continue;
              }
              if (verify.confirmedUncreated) {
                const rejectedRec: FlashLoopHedgeRecord = {
                  ...current,
                  status: 'rejected',
                  ackAt: this.now(),
                  error: '满请求有效期连续查无且后置账户净仓核对一致，确认未创建',
                };
                try {
                  if (!this.store.rejectUncreatedHedge(rejectedRec)) {
                    current = this.store.getHedge(hedge.clientOrderId) ?? current;
                    if (hasWorkingHedgeEvidence(current)) {
                      sawWorkingOrder = true;
                      continue;
                    }
                    return {
                      settled: false,
                      filledQty: current.filledQty,
                      deltaQty: totalDelta,
                      avgPrice: lastAvg,
                      feeUsd: current.feeUsd ?? 0,
                      reason: '原单在判定未创建前出现新证据或归属变化，保留原号继续核查',
                    };
                  }
                } catch (dbErr) {
                  const reason = `未知对冲单 ${current.clientOrderId}（持仓 ${positionId.slice(0, 8)}）确认未创建状态落库失败：${sanitizeFlashLoopError(dbErr)}`;
                  this.log(reason);
                  this.onHaltNeeded?.(reason, 'security');
                  this.onAlert?.('apyx-fault', `【Apyx 循环贷数据库写失败】${reason}`);
                  return { settled: false, filledQty: current.filledQty, deltaQty: totalDelta, avgPrice: lastAvg, feeUsd: current.feeUsd ?? 0, reason };
                }
                return { settled: true, filledQty: '0', deltaQty: '0', avgPrice: null, feeUsd: 0, reason: null };
              }
              return { settled: false, filledQty: current.filledQty, deltaQty: totalDelta, avgPrice: lastAvg, feeUsd: current.feeUsd ?? 0, reason: verify.reason };
            }
            if (!paddedValidity && idx === delays.length - 1) {
              // P2-33（对齐 hedger.ts:2009-2013）：冷启动或长有效期下总退避未覆盖 requestValidityMs 时，补等至 validityMs + 500ms 再做最终查单与账户核对
              paddedValidity = true;
              delays.push(Math.max(500, validityMs - elapsed + 500));
            }
          }
          continue;
        }

        consecutiveNotFound = 0;
        const filled = report.filledQuantity;
        const avg = report.averagePrice;
        const feeUsd = !isZero(filled) && avg ? Number((Number(mul(filled, avg)) * BINANCE_TAKER_FEE_RATE).toFixed(4)) : 0;
        const t = this.now();

        if (!report.terminal) {
          sawWorkingOrder = true;
          let partialSaved: { hedge: FlashLoopHedgeRecord; deltaQty: string };
          try {
            partialSaved = this.store.saveHedgeAndAccruePosition({
              ...current,
              filledQty: filled,
              avgPrice: avg ?? current.avgPrice,
              feeUsd: feeUsd > 0 ? feeUsd : current.feeUsd,
              remoteId: report.remoteId,
              ackAt: t,
              error: workingHedgeReceipt,
            }, t);
          } catch (dbErr) {
            const reason = `未知对冲单 ${current.clientOrderId}（持仓 ${positionId.slice(0, 8)}）部分成交进度落库失败：${sanitizeFlashLoopError(dbErr)}`;
            this.log(reason);
            this.onHaltNeeded?.(reason, 'security');
            this.onAlert?.('apyx-fault', `【Apyx 循环贷数据库写失败】${reason}`);
            if (orderReq.timeInForce === 'gtx' && typeof this.binance.cancel === 'function') {
              const cancelCtrl = new AbortController();
              const cancelTimer = setTimeout(
                () => cancelCtrl.abort(new DOMException('GTX 核查落库失败尽责撤单超时', 'TimeoutError')),
                GTX_CANCEL_TIMEOUT_MS,
              );
              cancelTimer.unref?.();
              try {
                await this.binance.cancel(this.binding, orderReq, {
                  beforeSend: () => {},
                  signal: cancelCtrl.signal,
                  remoteId: report.remoteId ?? current.remoteId,
                  expectedAssetClass: 'equity',
                });
              } catch { /* 尽责撤单失败已停机告警 */ } finally {
                clearTimeout(cancelTimer);
              }
            }
            return { settled: false, filledQty: current.filledQty, deltaQty: totalDelta, avgPrice: lastAvg, feeUsd: current.feeUsd ?? 0, reason };
          }
          current = partialSaved.hedge;
          if (!isZero(partialSaved.deltaQty) && (avg ?? current.avgPrice)) {
            lastAvg = weightedAvg(totalDelta, lastAvg, partialSaved.deltaQty, (avg ?? current.avgPrice)!);
            totalDelta = add(totalDelta, partialSaved.deltaQty);
          }
          // P2（docs/apyx.md:571）：reconcileUnknownHedge 观测到滞留 GTX 挂单时主动撤清
          if (orderReq.timeInForce === 'gtx' && this.binance.cancel) {
            const cancelCtrl = new AbortController();
            const cancelTimer = setTimeout(
              () => cancelCtrl.abort(new DOMException('GTX 滞留挂单撤单超时', 'TimeoutError')),
              GTX_CANCEL_TIMEOUT_MS,
            );
            cancelTimer.unref?.();
            let canceled: OrderReport | null = null;
            try {
              canceled = await this.binance.cancel(this.binding, orderReq, {
                beforeSend: () => {},
                signal: cancelCtrl.signal,
                remoteId: current.remoteId,
                expectedAssetClass: 'equity',
              });
            } catch {
              // 撤单网络异常留待下一轮继续查证
            } finally {
              clearTimeout(cancelTimer);
            }
            if (canceled?.terminal) {
              const cAt = this.now();
              const cFilled = canceled.filledQuantity;
              const cAvg = canceled.averagePrice ?? current.avgPrice;
              const cFee = !isZero(cFilled) && cAvg ? Number((Number(mul(cFilled, cAvg)) * BINANCE_TAKER_FEE_RATE).toFixed(4)) : 0;
              const cStatus: FlashLoopHedgeRecord['status'] =
                canceled.status === 'filled' ? 'filled'
                  : !isZero(cFilled) ? 'partial'
                    : canceled.status === 'rejected' ? 'rejected'
                      : 'canceled';
              let cSaved: { hedge: FlashLoopHedgeRecord; deltaQty: string };
              try {
                cSaved = this.store.saveHedgeAndAccruePosition({
                  ...current,
                  filledQty: cFilled,
                  avgPrice: cAvg,
                  feeUsd: cFee > 0 ? cFee : null,
                  status: cStatus,
                  remoteId: canceled.remoteId,
                  ackAt: cAt,
                  error: null,
                }, cAt);
              } catch (dbErr) {
                const reason = `未知对冲单 ${current.clientOrderId}（持仓 ${positionId.slice(0, 8)}）撤单终态落库失败：${sanitizeFlashLoopError(dbErr)}`;
                this.log(reason);
                this.onHaltNeeded?.(reason, 'security');
                this.onAlert?.('apyx-fault', `【Apyx 循环贷数据库写失败】${reason}`);
                return { settled: false, filledQty: current.filledQty, deltaQty: totalDelta, avgPrice: lastAvg, feeUsd: current.feeUsd ?? 0, reason };
              }
              if (!isZero(cSaved.deltaQty) && cAvg) {
                lastAvg = weightedAvg(totalDelta, lastAvg, cSaved.deltaQty, cAvg);
                totalDelta = add(totalDelta, cSaved.deltaQty);
              }
              if (cSaved.hedge.status === 'unknown') {
                current = cSaved.hedge;
                continue;
              }
              return { settled: true, filledQty: cSaved.hedge.filledQty, deltaQty: totalDelta, avgPrice: cAvg ?? lastAvg, feeUsd: cFee, reason: null };
            }
          }
          continue;
        }

        const finalStatus: FlashLoopHedgeRecord['status'] =
          report.status === 'filled' ? 'filled'
            : !isZero(filled) ? 'partial'
              : report.status === 'rejected' ? 'rejected'
                : 'canceled';
        const effectiveAvg = avg ?? current.avgPrice;
        let finalSaved: { hedge: FlashLoopHedgeRecord; deltaQty: string };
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
          const reason = `未知对冲单 ${current.clientOrderId}（持仓 ${positionId.slice(0, 8)}）终态成交落库失败：${sanitizeFlashLoopError(dbErr)}`;
          this.log(reason);
          this.onHaltNeeded?.(reason, 'security');
          this.onAlert?.('apyx-fault', `【Apyx 循环贷数据库写失败】${reason}`);
          return { settled: false, filledQty: current.filledQty, deltaQty: totalDelta, avgPrice: lastAvg, feeUsd: current.feeUsd ?? 0, reason };
        }
        if (!isZero(finalSaved.deltaQty) && effectiveAvg) {
          lastAvg = weightedAvg(totalDelta, lastAvg, finalSaved.deltaQty, effectiveAvg);
          totalDelta = add(totalDelta, finalSaved.deltaQty);
        }
        if (finalSaved.hedge.status === 'unknown') {
          current = finalSaved.hedge;
          continue;
        }
        return { settled: true, filledQty: finalSaved.hedge.filledQty, deltaQty: totalDelta, avgPrice: effectiveAvg ?? lastAvg, feeUsd, reason: null };
      } catch (error) {
        consecutiveNotFound = 0;
        this.log(`核查未知对冲单 ${current.clientOrderId} 读失败：${sanitizeFlashLoopError(error)}`);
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

  private async verifyZeroImpactOnAccount(
    hedge: FlashLoopHedgeRecord,
    positionId: string,
    signal: AbortSignal,
  ): Promise<{ confirmedUncreated: boolean; reason: string | null }> {
    const currentKey = hedgeAccountKey(this.binding);
    if (!this.binance || !this.binding || !currentKey) {
      return { confirmedUncreated: false, reason: 'Binance 连接器不可用' };
    }
    // P1-6：绝不在缺失原账户绑定或已切换 Binance 账户时按空仓账户推定原委托未创建
    if (!hedge.binanceAccountKey || hedge.binanceAccountKey !== currentKey) {
      return { confirmedUncreated: false, reason: '未知对冲单缺少原 Binance 账户绑定或与当前账户不一致，拒绝推定未创建' };
    }

    // L091 / P0-2：先完成末次异步账户查询，再在其返回之后重读本地原单、活跃仓与未结对冲台账做最终判定！
    const requestedAt = this.now();
    let snap: AccountSnapshot | null = null;
    if (this.l205Coordinator) {
      const check = await this.l205Coordinator.verifyAccount({
        engineId: 'flash_loop',
        binance: this.binance,
        binding: this.binding,
        signal,
        insideHedgeQueue: true,
        allowOwnUnsettledOrders: false,
        excludeClientOrderId: hedge.clientOrderId,
        blockOnPeerUnsettled: true,
        blockOnPeerAttention: true,
        allowAdlForUnwind: false,
        selfLedgerFallback: this.readSelfLedger?.(currentKey),
      });
      this.recordOpenOrderEvidence(check.accountSnapshot);
      if (check.status !== 'ok') {
        return { confirmedUncreated: false, reason: check.reason ?? '共享 L205 子账本后置核对未通过' };
      }
      snap = check.accountSnapshot;
    } else {
      try {
        snap = await this.readBoundAccount(signal);
      } catch (error) {
        return { confirmedUncreated: false, reason: `后置账户核对读取失败：${sanitizeFlashLoopError(error)}` };
      }
    }

    const original = this.store.getHedge(hedge.clientOrderId);
    const pos = this.store.getPosition(positionId);
    if (!original || !pos || pos.status === 'closed' || pos.binanceAccountKey !== currentKey || original.binanceAccountKey !== currentKey
      || pos.id !== original.positionId || original.remoteId !== null || !isZero(original.filledQty)) {
      return { confirmedUncreated: false, reason: '已观察到原委托或其仓位归属已变化，须按原号查清终态' };
    }
    const otherUnsettled = this.store.listUnsettledHedges().filter(
      h => h.clientOrderId !== hedge.clientOrderId && h.mode === 'live' && (!h.binanceAccountKey || h.binanceAccountKey === currentKey),
    );
    if (otherUnsettled.length > 0) {
      return { confirmedUncreated: false, reason: `存在其他未结 STRC 对冲单（${otherUnsettled[0]!.clientOrderId}）` };
    }
    const activePositions = this.store.listActivePositions('live');
    if (activePositions.some(p => p.id !== positionId && p.status === 'attention' && (!p.binanceAccountKey || p.binanceAccountKey === currentKey))) {
      return { confirmedUncreated: false, reason: '存在其他待人工核对的循环贷持仓，拒绝按账户净仓推定未创建' };
    }

    if (!snap || !currentStrcSnapshot(snap.receivedAt, this.now(), STRC_MAX_STALE_MS, requestedAt)) {
      return { confirmedUncreated: false, reason: '后置账户快照已过期或并非本轮读取，保留原委托待核' };
    }
    if (this.l205Coordinator) {
      const recheck = this.l205Coordinator.evaluateAccountSnapshot({
        engineId: 'flash_loop',
        accountKey: currentKey,
        snapshot: snap,
        allowOwnUnsettledOrders: false,
        excludeClientOrderId: hedge.clientOrderId,
        blockOnPeerUnsettled: true,
        blockOnPeerAttention: true,
        allowAdlForUnwind: false,
        selfLedgerFallback: this.readSelfLedger?.(currentKey),
      });
      if (recheck.status !== 'ok') {
        return { confirmedUncreated: false, reason: recheck.reason ?? '共享 L205 子账本后置复核未通过' };
      }
      return { confirmedUncreated: true, reason: null };
    }

    const openForSym = snap.openOrders.filter(o => o.symbol.toUpperCase() === APYX_HEDGE_SYMBOL);
    if (openForSym.length > 0) {
      return { confirmedUncreated: false, reason: `Binance 账户仍有 ${openForSym.length} 笔 STRCUSDT 活动挂单` };
    }
    const longRow = snap.positions.find(p => p.symbol.toUpperCase() === APYX_HEDGE_SYMBOL && p.side === 'long');
    if (longRow && !isZero(longRow.quantity)) {
      return { confirmedUncreated: false, reason: `Binance 账户存在未预期 STRCUSDT 多头 ${longRow.quantity}` };
    }
    const shortRow = snap.positions.find(p => p.symbol.toUpperCase() === APYX_HEDGE_SYMBOL && p.side === 'short');
    const remoteShort = shortRow ? shortRow.quantity : '0';
    let localNetShort = '0';
    for (const p of activePositions) {
      const hasExp = !isZero(p.hedgeQty) || !isZero(p.unwoundHedgeQty) || p.status === 'hedging';
      if (hasExp && !p.binanceAccountKey) {
        return { confirmedUncreated: false, reason: '存在原账户不明的循环贷持仓，拒绝按账户净仓推定未创建' };
      }
      if (p.binanceAccountKey !== currentKey) continue;
      const net = sub(p.hedgeQty, p.unwoundHedgeQty);
      if (cmp(net, '0') < 0) {
        return { confirmedUncreated: false, reason: '本地循环贷 STRC 平空累计超过开空，须人工核对' };
      }
      if (cmp(net, '0') > 0) localNetShort = add(localNetShort, net);
    }
    if (cmp(remoteShort, localNetShort) !== 0) {
      return {
        confirmedUncreated: false,
        reason: `Binance STRCUSDT 实际空仓（${remoteShort}）与本地循环贷净空仓（${localNetShort}）不一致`,
      };
    }
    return { confirmedUncreated: true, reason: null };
  }

  private escalateAttention(positionId: string, reason: string): void {
    let dbWriteFailed = false;
    try {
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
    } catch (dbErr) {
      dbWriteFailed = true;
      const dbReason = `持仓 ${positionId.slice(0, 8)} 标记 attention 落库失败：${sanitizeFlashLoopError(dbErr)}`;
      this.log(dbReason);
      this.onAlert?.('apyx-fault', `【Apyx 循环贷数据库写失败】${dbReason}`);
    }
    this.onHaltNeeded?.(reason, dbWriteFailed || isSecurityAttentionReason(reason) ? 'security' : 'ops');
    this.onAlert?.('apyx-fault', `【Apyx 循环贷 STRC 对冲异常】持仓 ${positionId.slice(0, 8)} 已转人工核对并触发停机：${reason}`);
  }
}
