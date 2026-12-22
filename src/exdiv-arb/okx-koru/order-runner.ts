// OKX 原生 1:3 单账户核清与下单执行器（R3 核心资金链路辅助模块，零循环依赖）。
// 完整保留一期全部 R3 不变量并按 ResolvedOkxAccount / UID 物理隔离参数化：
// - B-P0-1：bookedFilledSz/bookedFee 同事务增量入账，在途轮询绝不提前入账；
// - B-P0-3：每阶段独立 withPhaseSignal（基于 anySignal，严禁原生 AbortSignal.any）；
// - B-P1-1：long_short_mode 只减单 L234 回显兼容；
// - RB2-P0-1：IOC 非终态撤单 synced 标志保护，同步失败转 uncertain；
// - RB2-P0-2：memoryLedgerBlocked 入口与返回 'settled' 前双检，任何策略下立即锁停全池；
// - 零明文 UID 泄露：maskPositionForView / maskOrderForView / maskJobForView 严格脱敏。
import { anySignal } from '../../any-signal.mjs';
import { ContractError } from '../../contracts.ts';
import { add, cmp, fromUnits, isZero, sub, units } from '../../decimal.ts';
import { maskOkx } from '../../live/okx-account.ts';
import { sanitizeErrorText } from '../types.ts';
import type { ResolvedOkxAccount } from './okx-accounts.ts';
import type { OkxKoruClient, OkxRemoteOrderDetail, OkxRemotePosition } from './okx-client.ts';
import type { OkxKoruStore } from './store.ts';
import {
  OKX_EWY_INST_ID,
  OKX_KORU_INST_ID,
  formatOkxKoruClOrdId,
  isOkxKoruClOrdId,
  type OkxKoruAccountPositionRecord,
  type OkxKoruAccountSource,
  type OkxKoruInstId,
  type OkxKoruJob,
  type OkxKoruOrderRecord,
  type OkxKoruOrderRole,
  type OkxKoruPosition,
  type OkxKoruSettledBarrier,
  type OkxOrderFillEvidence,
  type OkxPosMode,
} from './types.ts';

export const L234_MAX_PENDING_CHECKS = 5;
export const L234_BARRIER_WINDOW_MS = 10_000;
export const MAX_CANCEL_POLL_ATTEMPTS = 10;

const round2 = (v: number): number => Math.round(v * 100) / 100;
const round6 = (v: number): number => Math.round(v * 1_000_000) / 1_000_000;

export function maskPositionForView(pos: OkxKoruPosition): OkxKoruPosition {
  return {
    ...pos,
    bindingUid: pos.bindingUid ? (maskOkx(pos.bindingUid) ?? '***') : null,
  };
}

export function maskOrderForView(order: OkxKoruOrderRecord): OkxKoruOrderRecord {
  const { bindingUid, ...rest } = order;
  const uidMasked = order.uidMasked ?? (bindingUid ? (maskOkx(bindingUid) ?? '***') : undefined);
  return {
    ...rest,
    ...(uidMasked !== undefined ? { uidMasked } : {}),
  };
}

export function maskJobForView(job: OkxKoruJob): OkxKoruJob {
  const { participantUids: _participantUids, activeTokenUid: _activeTokenUid, ...rest } = job;
  return {
    ...rest,
    bindingUid: job.bindingUid ? (maskOkx(job.bindingUid) ?? '***') : '',
    orders: job.orders.map(maskOrderForView),
  };
}

/** 单阶段独立有界信号（B-P0-3，严禁跨批共享外层 settleSignal，统一走 anySignal / L206）。 */
export async function withPhaseSignal<T>(
  timeoutMs: number,
  fn: (phaseSignal: AbortSignal) => Promise<T>,
  extraSignals: readonly (AbortSignal | null | undefined)[] = [],
): Promise<T> {
  const phaseController = new AbortController();
  const phaseSignal = anySignal([phaseController.signal, ...extraSignals], timeoutMs);
  try {
    return await fn(phaseSignal);
  } finally {
    phaseController.abort();
  }
}

export function weightedAvgPrice(oldQty: string, oldAvg: string | null, addQty: string, addAvg: string): string {
  const oq = units(oldQty);
  const aq = units(addQty);
  const total = oq + aq;
  if (total <= 0n) return addAvg;
  if (oq <= 0n || !oldAvg) return addAvg;
  const oa = units(oldAvg);
  const aa = units(addAvg);
  const numerator = oq * oa + aq * aa;
  return fromUnits(numerator / total);
}

export function resolveOrderPosSide(
  posMode: OkxPosMode,
  intent: 'open_long' | 'close_long' | 'open_short' | 'close_short',
): { posSide: 'net' | 'long' | 'short'; side: 'buy' | 'sell'; reduceOnly: boolean } {
  switch (intent) {
    case 'open_long':
      return { posSide: posMode === 'one-way' ? 'net' : 'long', side: 'buy', reduceOnly: false };
    case 'close_long':
      return { posSide: posMode === 'one-way' ? 'net' : 'long', side: 'sell', reduceOnly: true };
    case 'open_short':
      return { posSide: posMode === 'one-way' ? 'net' : 'short', side: 'sell', reduceOnly: false };
    case 'close_short':
      return { posSide: posMode === 'one-way' ? 'net' : 'short', side: 'buy', reduceOnly: true };
  }
}

export function extractRemoteLegQuantities(positions: readonly OkxRemotePosition[]): {
  ewyLong: string;
  ewyShort: string;
  koruLong: string;
  koruShort: string;
  ewyLongPos: OkxRemotePosition | null;
  koruShortPos: OkxRemotePosition | null;
  hasIsolated: boolean;
} {
  let ewyLong = '0';
  let ewyShort = '0';
  let koruLong = '0';
  let koruShort = '0';
  let ewyLongPos: OkxRemotePosition | null = null;
  let koruShortPos: OkxRemotePosition | null = null;
  let hasIsolated = false;

  for (const pos of positions) {
    if (pos.mgnMode !== 'cross') hasIsolated = true;
    if (pos.instId === OKX_EWY_INST_ID) {
      if (pos.side === 'long') {
        ewyLong = add(ewyLong, pos.qty);
        ewyLongPos = pos;
      } else {
        ewyShort = add(ewyShort, pos.qty);
      }
    } else if (pos.instId === OKX_KORU_INST_ID) {
      if (pos.side === 'short') {
        koruShort = add(koruShort, pos.qty);
        koruShortPos = pos;
      } else {
        koruLong = add(koruLong, pos.qty);
      }
    }
  }
  return { ewyLong, ewyShort, koruLong, koruShort, ewyLongPos, koruShortPos, hasIsolated };
}

export function summarizeFills(fillsByTradeId: Record<string, OkxOrderFillEvidence>): {
  totalSz: string;
  avgPx: string | null;
  totalFee: string;
} {
  let totalQtyU = 0n;
  let weightedPxNum = 0n;
  let totalFeeU = 0n;
  for (const fill of Object.values(fillsByTradeId)) {
    const q = units(fill.fillSz);
    const p = units(fill.fillPx);
    const f = units(fill.fee);
    totalQtyU += q;
    weightedPxNum += q * p;
    totalFeeU += f;
  }
  return {
    totalSz: fromUnits(totalQtyU),
    avgPx: totalQtyU > 0n ? fromUnits(weightedPxNum / totalQtyU) : null,
    totalFee: fromUnits(totalFeeU),
  };
}

export function mergeFillsIntoOrder(order: OkxKoruOrderRecord, fills: readonly OkxOrderFillEvidence[]): void {
  for (const fill of fills) {
    const prev = order.fillsByTradeId[fill.tradeId];
    if (prev) {
      if (prev.ordId !== fill.ordId || cmp(prev.fillSz, fill.fillSz) !== 0 || cmp(prev.fillPx, fill.fillPx) !== 0) {
        throw new Error(`订单 ${order.clOrdId} 的 tradeId=${fill.tradeId} 成交证据冲突`);
      }
    } else {
      order.fillsByTradeId[fill.tradeId] = { ...fill };
    }
  }
}

export function applyFillDeltaToPosition(
  pos: OkxKoruPosition,
  params: {
    instId: OkxKoruInstId;
    side: 'buy' | 'sell';
    deltaQty: string;
    avgPx: string;
    feeDelta: string;
    bindingUid: string;
    accountSource: OkxKoruAccountSource;
    posMode: OkxPosMode;
    addInitialEwyNotionalUsd?: number;
    nowMs: number;
  },
): void {
  if (isZero(params.deltaQty)) return;
  const t = params.nowMs;
  pos.bindingUid = params.bindingUid;
  pos.accountSource = params.accountSource;
  pos.posMode = params.posMode;
  // OKX 手续费负数表示扣费、正数表示 VIP 返佣，故累加 -feeDelta 核算净手续费支出（B-P2-4）
  const feeNum = Number(params.feeDelta);
  if (Number.isFinite(feeNum)) {
    pos.feesUsd = round6(pos.feesUsd + (-feeNum));
  }

  if (params.instId === OKX_EWY_INST_ID && params.side === 'buy') {
    pos.ewyAvgPx = weightedAvgPrice(pos.ewyQty, pos.ewyAvgPx, params.deltaQty, params.avgPx);
    pos.ewyQty = add(pos.ewyQty, params.deltaQty);
    if (params.addInitialEwyNotionalUsd && params.addInitialEwyNotionalUsd > 0) {
      pos.initialEwyNotionalUsd = round2(pos.initialEwyNotionalUsd + params.addInitialEwyNotionalUsd);
    }
    if (pos.status === 'flat') {
      pos.status = 'open';
      pos.openedAt = pos.openedAt ?? t;
      pos.closedAt = null;
    }
  } else if (params.instId === OKX_KORU_INST_ID && params.side === 'sell') {
    pos.koruAvgPx = weightedAvgPrice(pos.koruQty, pos.koruAvgPx, params.deltaQty, params.avgPx);
    pos.koruQty = add(pos.koruQty, params.deltaQty);
    if (pos.status === 'flat') {
      pos.status = 'open';
      pos.openedAt = pos.openedAt ?? t;
      pos.closedAt = null;
    }
  } else if (params.instId === OKX_EWY_INST_ID && params.side === 'sell') {
    if (pos.ewyAvgPx) {
      const pnl = (Number(params.avgPx) - Number(pos.ewyAvgPx)) * Number(params.deltaQty);
      if (Number.isFinite(pnl)) pos.realizedPnlUsd = round6(pos.realizedPnlUsd + pnl);
    }
    pos.ewyQty = cmp(pos.ewyQty, params.deltaQty) > 0 ? sub(pos.ewyQty, params.deltaQty) : '0';
    if (isZero(pos.ewyQty)) pos.ewyAvgPx = null;
  } else if (params.instId === OKX_KORU_INST_ID && params.side === 'buy') {
    if (pos.koruAvgPx) {
      const pnl = (Number(pos.koruAvgPx) - Number(params.avgPx)) * Number(params.deltaQty);
      if (Number.isFinite(pnl)) pos.realizedPnlUsd = round6(pos.realizedPnlUsd + pnl);
    }
    pos.koruQty = cmp(pos.koruQty, params.deltaQty) > 0 ? sub(pos.koruQty, params.deltaQty) : '0';
    if (isZero(pos.koruQty)) pos.koruAvgPx = null;
  }

  if (isZero(pos.ewyQty) && isZero(pos.koruQty) && pos.status !== 'attention') {
    pos.status = 'flat';
    pos.ewyAvgPx = null;
    pos.koruAvgPx = null;
    pos.initialEwyNotionalUsd = 0;
    pos.bindingUid = null;
    pos.accountSource = null;
    pos.posMode = null;
    pos.attentionReason = null;
    pos.closedAt = t;
  }

  pos.revision++;
  pos.updatedAt = t;
}

export interface OrderRunnerContext {
  readonly store: OkxKoruStore;
  readonly client: OkxKoruClient;
  readonly now: () => number;
  readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly settleTimeoutMs: number;
  readonly pendingLagRetryDelayMs: number;
  readonly assertWriter?: () => void;
  readonly isStopRequested: () => boolean;
  readonly isEngineStopping: () => boolean;
  readonly isMemoryLedgerBlocked: () => boolean;
  readonly getMemoryLedgerBlockReason: () => string | null;
  readonly triggerLedgerBlocked: (err: unknown, context: string, uid?: string) => void;
  readonly onPosModeObserved: (uid: string, posMode: OkxPosMode, mainUid: string | null) => void;
  readonly getOrCreateAccountPosition: (
    uid: string,
    accountId: string,
    accountSource: OkxKoruAccountSource,
  ) => OkxKoruAccountPositionRecord;
}

export interface OrderRunner {
  syncOrderDetailAndFills(
    resolved: ResolvedOkxAccount,
    order: OkxKoruOrderRecord,
    detail: OkxRemoteOrderDetail,
    signal: AbortSignal,
  ): Promise<void>;
  verifyOrderSettledWithL234Barrier(
    resolved: ResolvedOkxAccount,
    order: OkxKoruOrderRecord,
    posMode: OkxPosMode,
    signal: AbortSignal,
    accountId?: string,
  ): Promise<{ ok: true } | { ok: false; reason: string }>;
  bookOrderFillDeltaInTx(params: {
    order: OkxKoruOrderRecord;
    job?: OkxKoruJob;
    bindingUid: string;
    accountId: string;
    accountSource: OkxKoruAccountSource;
    posMode: OkxPosMode;
    initialEwyIndexPx?: string;
    updateJobCompletedQty?: boolean;
  }): { deltaFilled: string; deltaFee: string };
  preflightRemoteState(
    resolved: ResolvedOkxAccount,
    signal: AbortSignal,
    opts: { allowRemotePosition: boolean; expectedUid: string | null },
  ): Promise<{
    posMode: OkxPosMode;
    mainUid: string | null;
    remoteEwyLong: string;
    remoteKoruShort: string;
    remotePositions: OkxRemotePosition[];
  }>;
  runSinglePostOnlyOrder(params: {
    resolved: ResolvedOkxAccount;
    accountId: string;
    accountLabel: string;
    job: OkxKoruJob;
    jobHex14: string;
    batchIndex: number;
    role: 'mo' | 'mc' | 'rb';
    attempt: number;
    side: 'buy' | 'sell';
    posMode: OkxPosMode;
    reduceOnly: boolean;
    px: string;
    sz: string;
    makerOrderTimeoutMs: number;
    stopSignal: AbortSignal;
    ewyIndexPxForInitial?: string;
    onInflightChange?: (inflightQty: string) => void;
  }): Promise<
    | {
        outcome: 'settled';
        order: OkxKoruOrderRecord;
        filledSz: string;
        avgPx: string | null;
        fee: string;
        postOnlyCanceled: boolean;
        timedOut: boolean;
        stopped: boolean;
      }
    | { outcome: 'rejected'; order: OkxKoruOrderRecord; postOnlyRejected: boolean; message: string }
    | { outcome: 'not_sent'; order: OkxKoruOrderRecord; message: string }
    | { outcome: 'attention'; reason: string }
  >;
  runSingleIocOrder(params: {
    resolved: ResolvedOkxAccount;
    accountId: string;
    accountLabel: string;
    job: OkxKoruJob;
    jobHex14: string;
    batchIndex: number;
    role: Exclude<OkxKoruOrderRole, 'mo' | 'mc'>;
    attempt: number;
    instId: OkxKoruInstId;
    side: 'buy' | 'sell';
    posMode: OkxPosMode;
    reduceOnly: boolean;
    px: string;
    sz: string;
    hedgedEwySz?: string;
    initialEwyIndexPx?: string;
  }): Promise<
    | { outcome: 'settled'; order: OkxKoruOrderRecord; filledSz: string; avgPx: string | null; fee: string }
    | { outcome: 'rejected'; order: OkxKoruOrderRecord; message: string }
    | { outcome: 'not_sent'; order: OkxKoruOrderRecord; message: string }
    | { outcome: 'attention'; reason: string }
  >;
}

export function createOrderRunner(ctx: OrderRunnerContext): OrderRunner {
  const {
    store,
    client,
    now,
    sleep,
    settleTimeoutMs,
    pendingLagRetryDelayMs,
    assertWriter,
    isStopRequested,
    isEngineStopping,
    isMemoryLedgerBlocked,
    getMemoryLedgerBlockReason,
    triggerLedgerBlocked,
    onPosModeObserved,
    getOrCreateAccountPosition,
  } = ctx;

  async function syncOrderDetailAndFills(
    resolved: ResolvedOkxAccount,
    order: OkxKoruOrderRecord,
    detail: OkxRemoteOrderDetail,
    signal: AbortSignal,
  ): Promise<void> {
    order.remoteOrdId = detail.ordId;
    order.status = detail.status;
    order.cancelSource = detail.cancelSource;
    order.exchangeUpdatedAt = detail.uTime;
    order.updatedAt = now();

    if (!isZero(detail.accFillSz)) {
      const fills = await client.readOrderFills(
        resolved.credentials,
        { instId: order.instId, ordId: detail.ordId },
        signal,
      );
      mergeFillsIntoOrder(order, fills);
      const summary = summarizeFills(order.fillsByTradeId);
      if (cmp(summary.totalSz, detail.accFillSz) >= 0 && !isZero(summary.totalSz)) {
        order.filledSz = summary.totalSz;
        order.avgPx = summary.avgPx ?? detail.avgPx;
        order.fee = summary.totalFee;
      } else {
        order.filledSz = detail.accFillSz;
        order.avgPx = detail.avgPx ?? summary.avgPx;
        order.fee = !isZero(detail.fee) ? detail.fee : summary.totalFee;
      }
    } else {
      order.filledSz = '0';
      order.avgPx = null;
      order.fee = detail.fee;
    }
  }

  /**
   * L234：刚结清本单写入按 UID 隔离的 settledOrderBarriers 后，对 orders-pending 进行有界核清（最多 5 次，独立预算）。
   * - 发现外来挂单、条件单或本单回显字段与屏障矛盾 -> 0 重试立即失败；
   * - 全字段严格匹配刚结清本单（含 B-P1-1 双向只减单回显兼容） -> 有界重读最多 5 次；仍滞留则失败转 attention。
   */
  async function verifyOrderSettledWithL234Barrier(
    resolved: ResolvedOkxAccount,
    order: OkxKoruOrderRecord,
    posMode: OkxPosMode,
    signal: AbortSignal,
    accountId?: string,
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    if (!order.remoteOrdId) {
      return { ok: false, reason: `已结清本单 ${order.clOrdId} 缺少交易所 remoteOrdId，无法建立 L234 屏障` };
    }
    const terminalStatus: OkxKoruSettledBarrier['status'] =
      order.status === 'filled' ? 'filled' : order.status === 'expired' ? 'expired' : 'canceled';
    const effAccountId = accountId ?? order.accountId ?? resolved.accountId ?? 'dedicated';
    const barrier: OkxKoruSettledBarrier = {
      clOrdId: order.clOrdId,
      remoteOrdId: order.remoteOrdId,
      bindingUid: resolved.uid,
      accountId: effAccountId,
      instId: order.instId,
      side: order.side,
      posMode,
      posSide: order.posSide,
      tdMode: 'cross',
      reduceOnly: order.reduceOnly,
      ordType: order.ordType,
      requestedSz: order.requestedSz,
      requestedPx: order.requestedPx,
      filledSz: order.filledSz,
      status: terminalStatus,
      settledAt: now(),
      exchangeUpdatedAt: order.exchangeUpdatedAt,
    };

    try {
      store.putAccountSettledBarrier(resolved.uid, barrier);
    } catch (err) {
      triggerLedgerBlocked(err, '写入 L234 已结清屏障失败', resolved.uid);
      return { ok: false, reason: `写入 L234 屏障失败：${sanitizeErrorText(err)}` };
    }

    for (let attempt = 0; attempt < L234_MAX_PENDING_CHECKS; attempt++) {
      let pending;
      try {
        pending = await client.readPendingOrders(resolved.credentials, signal);
      } catch (err) {
        return { ok: false, reason: `L234 挂单核清读取失败：${sanitizeErrorText(err)}` };
      }

      if (pending.algos.length > 0) {
        return { ok: false, reason: `检测到 ${pending.algos.length} 笔活动条件单/策略单，立即终止转人工核对` };
      }

      if (pending.orders.length === 0) {
        try {
          store.deleteAccountSettledBarrier(resolved.uid, barrier.clOrdId);
        } catch (err) {
          triggerLedgerBlocked(err, '清理 L234 屏障失败', resolved.uid);
          return { ok: false, reason: `清理 L234 屏障失败：${sanitizeErrorText(err)}` };
        }
        return { ok: true };
      }

      for (const row of pending.orders) {
        if (row.clOrdId !== barrier.clOrdId) {
          return {
            ok: false,
            reason: `L234 挂单核清发现非本单活动挂单（ordId=${row.ordId}, clOrdId=${row.clOrdId || '空'}），0 重试转人工核对`,
          };
        }
        const barrierPosMode: OkxPosMode = barrier.posMode ?? (barrier.posSide === 'net' ? 'one-way' : 'hedge');
        const barrierPosSide = barrier.posSide ?? (barrierPosMode === 'one-way' ? 'net' : order.posSide);
        const barrierTdMode = barrier.tdMode ?? 'cross';
        const tdModeOk = !row.tdMode || row.tdMode === barrierTdMode;
        const windowOk = now() - barrier.settledAt <= L234_BARRIER_WINDOW_MS;
        // B-P1-1：long_short_mode 双向只减单 OKX 回显 reduceOnly="false"，须按 posSide 核验
        const modeSideOk = barrierPosMode === 'one-way'
          ? (row.reduceOnly === barrier.reduceOnly && row.posSide === 'net')
          : (row.posSide === barrierPosSide);
        const exactMatch =
          windowOk
          && tdModeOk
          && modeSideOk
          && row.ordId === barrier.remoteOrdId
          && row.instId === barrier.instId
          && row.side === barrier.side
          && row.ordType === barrier.ordType
          && cmp(row.sz, barrier.requestedSz) === 0
          && cmp(row.px, barrier.requestedPx) === 0
          && cmp(row.accFillSz, barrier.filledSz) <= 0
          && (barrier.exchangeUpdatedAt === null || row.uTime <= barrier.exchangeUpdatedAt);
        if (!exactMatch) {
          return {
            ok: false,
            reason: `L234 挂单滞留回显字段与刚结清本单 ${barrier.clOrdId} 矛盾或超时窗，禁止静默过滤，转人工核对`,
          };
        }
      }

      if (attempt + 1 < L234_MAX_PENDING_CHECKS) {
        await sleep(pendingLagRetryDelayMs, signal);
      }
    }

    return {
      ok: false,
      reason: `撤单/结清后 orders-pending 连续 ${L234_MAX_PENDING_CHECKS} 次仍滞留本单 ${barrier.clOrdId}（L234），停止续批转人工核对`,
    };
  }

  /**
   * B-P0-1：bookedFilledSz / bookedFee 仅在与按 UID 隔离的 account_positions 入账同一 SQLite 事务提交后推进；
   * 使用显式 store.saveAccountPosition + 两参 store.recordOrderProgress 保证原子性且兼容 2 参 mock 包装器（RB2-P0-2）。
   */
  function bookOrderFillDeltaInTx(params: {
    order: OkxKoruOrderRecord;
    job?: OkxKoruJob;
    bindingUid: string;
    accountId: string;
    accountSource: OkxKoruAccountSource;
    posMode: OkxPosMode;
    initialEwyIndexPx?: string;
    updateJobCompletedQty?: boolean;
  }): { deltaFilled: string; deltaFee: string } {
    const prevBookedSz = params.order.bookedFilledSz ?? '0';
    const prevBookedFee = params.order.bookedFee ?? '0';
    const finalFilledSz = params.order.filledSz;
    const finalFee = params.order.fee;
    const deltaFilled = cmp(finalFilledSz, prevBookedSz) > 0 ? sub(finalFilledSz, prevBookedSz) : '0';
    const deltaFee = sub(finalFee, prevBookedFee);
    const hasDeltaFill = !isZero(deltaFilled) && params.order.avgPx !== null;
    const nextBookedSz = hasDeltaFill ? finalFilledSz : prevBookedSz;
    const nextBookedFee = hasDeltaFill ? finalFee : prevBookedFee;

    const prevCompletedEwy = params.job?.completedEwyQty;
    const prevCompletedKoru = params.job?.completedKoruQty;
    const prevJobUpdatedAt = params.job?.updatedAt;

    try {
      store.transaction(() => {
        const ts = now();
        let accountPosToSave: OkxKoruAccountPositionRecord | undefined;
        if (hasDeltaFill) {
          const acctPos = getOrCreateAccountPosition(params.bindingUid, params.accountId, params.accountSource);
          const addInitial = params.initialEwyIndexPx
            && params.order.instId === OKX_EWY_INST_ID
            && params.order.side === 'buy'
            ? Number(deltaFilled) * Number(params.initialEwyIndexPx)
            : undefined;
          applyFillDeltaToPosition(acctPos.position, {
            instId: params.order.instId,
            side: params.order.side,
            deltaQty: deltaFilled,
            avgPx: params.order.avgPx!,
            feeDelta: deltaFee,
            bindingUid: params.bindingUid,
            accountSource: params.accountSource,
            posMode: params.posMode,
            addInitialEwyNotionalUsd: addInitial,
            nowMs: ts,
          });
          acctPos.accountId = params.accountId;
          acctPos.accountSource = params.accountSource;
          acctPos.updatedAt = ts;
          accountPosToSave = acctPos;

          if (params.job && params.updateJobCompletedQty) {
            if (params.order.instId === OKX_KORU_INST_ID) {
              params.job.completedKoruQty = add(params.job.completedKoruQty, deltaFilled);
            } else {
              params.job.completedEwyQty = add(params.job.completedEwyQty, deltaFilled);
            }
            params.job.updatedAt = ts;
          }
        }
        const orderToPersist: OkxKoruOrderRecord = {
          ...params.order,
          bindingUid: params.order.bindingUid || params.bindingUid,
          bookedFilledSz: nextBookedSz,
          bookedFee: nextBookedFee,
        };
        store.recordOrderProgress(orderToPersist, params.job);
        if (accountPosToSave) {
          store.saveAccountPosition(accountPosToSave);
        }
      });
    } catch (err) {
      if (params.job && params.updateJobCompletedQty) {
        if (prevCompletedEwy !== undefined) params.job.completedEwyQty = prevCompletedEwy;
        if (prevCompletedKoru !== undefined) params.job.completedKoruQty = prevCompletedKoru;
        if (prevJobUpdatedAt !== undefined) params.job.updatedAt = prevJobUpdatedAt;
      }
      throw err;
    }

    params.order.bookedFilledSz = nextBookedSz;
    params.order.bookedFee = nextBookedFee;
    return { deltaFilled, deltaFee };
  }

  async function preflightRemoteState(
    resolved: ResolvedOkxAccount,
    signal: AbortSignal,
    opts: { allowRemotePosition: boolean; expectedUid: string | null },
  ): Promise<{
    posMode: OkxPosMode;
    mainUid: string | null;
    remoteEwyLong: string;
    remoteKoruShort: string;
    remotePositions: OkxRemotePosition[];
  }> {
    const cfg = await client.readAccountConfig(resolved.credentials, signal);
    if (cfg.uid !== resolved.uid) {
      throw new ContractError(409, 'uid_mismatch', 'OKX 实盘返回 UID 与已解析账户不一致');
    }
    if (opts.expectedUid && opts.expectedUid !== cfg.uid) {
      throw new ContractError(409, 'uid_mismatch', 'OKX 当前账户 UID 与现有持仓归属 UID 不一致');
    }
    onPosModeObserved(cfg.uid, cfg.posMode, cfg.mainUid);

    const pending = await client.readPendingOrders(resolved.credentials, signal);
    if (pending.algos.length > 0) {
      throw new ContractError(
        409,
        'foreign_open_order',
        `远端 OKX 账户（${resolved.label ?? resolved.uidMasked}）存在 ${pending.algos.length} 笔 EWY/KORU 条件单或策略委托，禁止执行`,
      );
    }
    const foreignOrder = pending.orders.find(o => !isOkxKoruClOrdId(o.clOrdId));
    if (foreignOrder) {
      throw new ContractError(
        409,
        'foreign_open_order',
        `远端 OKX 账户（${resolved.label ?? resolved.uidMasked}）存在非本模块活动挂单（${foreignOrder.instId} ordId=${foreignOrder.ordId}），禁止执行`,
      );
    }
    if (pending.orders.length > 0) {
      throw new ContractError(
        409,
        'open_orders_exist',
        `远端 OKX 账户（${resolved.label ?? resolved.uidMasked}）仍有 ${pending.orders.length} 笔未结清本模块挂单，请先执行核单`,
      );
    }

    const remotePositions = await client.readPositions(resolved.credentials, cfg.posMode, signal);
    const extracted = extractRemoteLegQuantities(remotePositions);
    if (extracted.hasIsolated) {
      throw new ContractError(409, 'isolated_position_exists', `远端 OKX 账户（${resolved.label ?? resolved.uidMasked}）存在逐仓（isolated）EWY/KORU 持仓，本策略仅支持全仓`);
    }
    if (!isZero(extracted.ewyShort) || !isZero(extracted.koruLong)) {
      throw new ContractError(409, 'remote_position_mismatch', `远端 OKX 账户（${resolved.label ?? resolved.uidMasked}）存在反向持仓（EWY 空头或 KORU 多头），禁止执行`);
    }
    if (!opts.allowRemotePosition && (!isZero(extracted.ewyLong) || !isZero(extracted.koruShort))) {
      throw new ContractError(
        409,
        'remote_position_exists',
        `远端 OKX 账户（${resolved.label ?? resolved.uidMasked}）已存在未归属 EWY/KORU 持仓（EWY 多=${extracted.ewyLong}, KORU 空=${extracted.koruShort}），按 L205 禁止盲目新开仓`,
      );
    }

    return {
      posMode: cfg.posMode,
      mainUid: cfg.mainUid,
      remoteEwyLong: extracted.ewyLong,
      remoteKoruShort: extracted.koruShort,
      remotePositions,
    };
  }

  async function runSinglePostOnlyOrder(params: {
    resolved: ResolvedOkxAccount;
    accountId: string;
    accountLabel: string;
    job: OkxKoruJob;
    jobHex14: string;
    batchIndex: number;
    role: 'mo' | 'mc' | 'rb';
    attempt: number;
    side: 'buy' | 'sell';
    posMode: OkxPosMode;
    reduceOnly: boolean;
    px: string;
    sz: string;
    makerOrderTimeoutMs: number;
    stopSignal: AbortSignal;
    ewyIndexPxForInitial?: string;
    onInflightChange?: (inflightQty: string) => void;
  }): Promise<
    | {
        outcome: 'settled';
        order: OkxKoruOrderRecord;
        filledSz: string;
        avgPx: string | null;
        fee: string;
        postOnlyCanceled: boolean;
        timedOut: boolean;
        stopped: boolean;
      }
    | { outcome: 'rejected'; order: OkxKoruOrderRecord; postOnlyRejected: boolean; message: string }
    | { outcome: 'not_sent'; order: OkxKoruOrderRecord; message: string }
    | { outcome: 'attention'; reason: string }
  > {
    const {
      resolved,
      accountId,
      accountLabel,
      job,
      jobHex14,
      batchIndex,
      role,
      attempt,
      side,
      posMode,
      reduceOnly,
      px,
      sz,
      makerOrderTimeoutMs,
      stopSignal,
      ewyIndexPxForInitial,
      onInflightChange,
    } = params;

    // RB2-P0-2：入口严检 memoryLedgerBlocked
    if (isMemoryLedgerBlocked()) {
      return { outcome: 'attention', reason: getMemoryLedgerBlockReason() ?? '账本已锁定禁止续发新单' };
    }
    const posMapping = resolveOrderPosSide(
      posMode,
      side === 'buy' ? 'open_long' : 'close_long',
    );
    const clOrdId = formatOkxKoruClOrdId(jobHex14, role, batchIndex, attempt);
    const ts = now();
    const order: OkxKoruOrderRecord = {
      clOrdId,
      jobId: job.id,
      bindingUid: resolved.uid,
      accountId,
      accountLabel,
      uidMasked: resolved.uidMasked,
      batchIndex,
      role,
      instId: OKX_EWY_INST_ID,
      side,
      posSide: posMapping.posSide,
      ordType: 'post_only',
      reduceOnly,
      requestedPx: px,
      requestedSz: sz,
      remoteOrdId: null,
      status: 'prepared',
      filledSz: '0',
      bookedFilledSz: '0',
      bookedFee: '0',
      hedgedEwySz: '0',
      avgPx: null,
      fee: '0',
      cancelSource: null,
      errorCode: null,
      errorMessage: null,
      fillsByTradeId: {},
      notFoundChecks: 0,
      firstNotFoundAt: null,
      lastNotFoundAt: null,
      sentAt: null,
      exchangeUpdatedAt: null,
      createdAt: ts,
      updatedAt: ts,
    };

    job.orders.push(order);
    job.updatedAt = ts;
    try {
      store.persistOrderIntent(job, order);
    } catch (err) {
      job.orders.pop();
      return { outcome: 'not_sent', order, message: `发单前落盘意图失败，零发单：${sanitizeErrorText(err)}` };
    }

    order.status = 'sending';
    order.sentAt = now();
    order.updatedAt = order.sentAt;
    try {
      store.recordOrderProgress(order, job);
    } catch (err) {
      order.status = 'not_sent';
      order.sentAt = null;
      order.errorMessage = `发单前状态更新失败，零发单：${sanitizeErrorText(err)}`;
      order.updatedAt = now();
      return { outcome: 'not_sent', order, message: order.errorMessage };
    }

    onInflightChange?.(sz);
    try {
      const placeRes = await withPhaseSignal(settleTimeoutMs, placeSignal =>
        client.placeOrder(
          resolved.credentials,
          {
            instId: OKX_EWY_INST_ID,
            clOrdId,
            side,
            posMode,
            posSide: posMapping.posSide,
            ordType: 'post_only',
            px,
            sz,
            reduceOnly,
          },
          {
            signal: placeSignal,
            beforeSend: () => {
              resolved.assertStillValid();
              assertWriter?.();
            },
          },
        ),
      );

      if (placeRes.kind === 'not_sent') {
        order.status = 'not_sent';
        order.errorMessage = placeRes.message;
        order.updatedAt = now();
        try { store.recordOrderProgress(order, job); } catch { /* 未发出 */ }
        return { outcome: 'not_sent', order, message: placeRes.message };
      }

      if (placeRes.kind === 'rejected') {
        order.status = 'rejected';
        order.errorCode = placeRes.code;
        order.errorMessage = placeRes.message;
        order.updatedAt = now();
        try {
          store.recordOrderProgress(order, job);
        } catch (err) {
          triggerLedgerBlocked(err, `记录被拒订单 ${clOrdId} 失败`, resolved.uid);
          return { outcome: 'attention', reason: `记录被拒订单写盘失败：${sanitizeErrorText(err)}` };
        }
        return { outcome: 'rejected', order, postOnlyRejected: placeRes.postOnlyRejected, message: placeRes.message };
      }

      if (placeRes.kind === 'uncertain') {
        order.status = 'uncertain';
        order.errorCode = placeRes.code ?? null;
        order.errorMessage = placeRes.message;
        order.updatedAt = now();
        try {
          store.recordOrderProgress(order, job);
        } catch (err) {
          triggerLedgerBlocked(err, `记录未决订单 ${clOrdId} 失败`, resolved.uid);
        }
        return { outcome: 'attention', reason: `账户「${accountLabel}」EWY Post-Only 下单回执不确定（${placeRes.message}），禁止重发，请按原 clOrdId=${clOrdId} 核单` };
      }

      order.remoteOrdId = placeRes.ordId;
      order.status = 'working';
      order.updatedAt = now();
      try {
        store.recordOrderProgress(order, job);
      } catch (err) {
        triggerLedgerBlocked(err, `EWY 挂单 ${clOrdId} 已受理但写盘失败`, resolved.uid);
        return { outcome: 'attention', reason: `EWY 挂单已受理但本地状态库写盘失败：${sanitizeErrorText(err)}` };
      }

      const deadline = now() + makerOrderTimeoutMs;
      const pollIntervalMs = Math.min(250, Math.max(15, Math.floor(makerOrderTimeoutMs / 10)));
      let timedOut = false;
      let stopped = false;
      let prefetchedDetail: OkxRemoteOrderDetail | null = null;

      for (;;) {
        let detail: OkxRemoteOrderDetail | null = prefetchedDetail;
        prefetchedDetail = null;
        if (detail === null) {
          try {
            detail = await withPhaseSignal(settleTimeoutMs, querySignal =>
              client.queryOrder(
                resolved.credentials,
                { instId: OKX_EWY_INST_ID, ordId: placeRes.ordId, clOrdId },
                querySignal,
              ),
            );
          } catch (err) {
            order.status = 'uncertain';
            order.errorMessage = sanitizeErrorText(err);
            order.updatedAt = now();
            try { store.recordOrderProgress(order, job); } catch (dbErr) { triggerLedgerBlocked(dbErr, '查询异常后写盘失败', resolved.uid); }
            return { outcome: 'attention', reason: `账户「${accountLabel}」EWY 挂单 ${clOrdId} 查单异常（${sanitizeErrorText(err)}），转人工核单` };
          }
        }

        if (detail === null) {
          order.status = 'uncertain';
          order.errorMessage = '已受理挂单返回 51603 查无记录';
          order.updatedAt = now();
          try { store.recordOrderProgress(order, job); } catch (dbErr) { triggerLedgerBlocked(dbErr, '51603 后写盘失败', resolved.uid); }
          return { outcome: 'attention', reason: `账户「${accountLabel}」EWY 挂单 ${clOrdId} 受理后查单返回 51603，转人工核单` };
        }

        if (detail.terminal) {
          try {
            await withPhaseSignal(settleTimeoutMs, fillsSignal =>
              syncOrderDetailAndFills(resolved, order, detail!, fillsSignal),
            );
          } catch (err) {
            order.status = 'uncertain';
            order.errorMessage = sanitizeErrorText(err);
            order.updatedAt = now();
            try { store.recordOrderProgress(order, job); } catch (dbErr) { triggerLedgerBlocked(dbErr, '同步成交失败后写盘失败', resolved.uid); }
            return { outcome: 'attention', reason: `账户「${accountLabel}」EWY 挂单 ${clOrdId} 成交明细核对失败：${sanitizeErrorText(err)}` };
          }

          // B-P0-1：先同事务落盘成交增量、按 UID 隔离持仓与 bookedFilledSz/bookedFee
          try {
            bookOrderFillDeltaInTx({
              order,
              job,
              bindingUid: resolved.uid,
              accountId,
              accountSource: resolved.source,
              posMode,
              initialEwyIndexPx: ewyIndexPxForInitial,
              updateJobCompletedQty: true,
            });
          } catch (err) {
            triggerLedgerBlocked(err, `EWY 挂单 ${clOrdId} 终态成交写盘失败`, resolved.uid);
            return { outcome: 'attention', reason: `EWY 挂单终态写盘失败：${sanitizeErrorText(err)}` };
          }

          // L234 刚结清本单 orders-pending 独立预算有界核清（B-P0-3 / B-P1-1）
          const l234 = await withPhaseSignal(settleTimeoutMs, l234Signal =>
            verifyOrderSettledWithL234Barrier(resolved, order, posMode, l234Signal, accountId),
          );
          if (!l234.ok) {
            return { outcome: 'attention', reason: l234.reason };
          }
          // RB2-P0-2：返回 'settled' 前双检 memoryLedgerBlocked
          if (isMemoryLedgerBlocked()) {
            return { outcome: 'attention', reason: getMemoryLedgerBlockReason() ?? '账本已锁定禁止续发新单' };
          }

          return {
            outcome: 'settled',
            order,
            filledSz: order.filledSz,
            avgPx: order.avgPx,
            fee: order.fee,
            postOnlyCanceled: detail.postOnlyCanceled,
            timedOut,
            stopped,
          };
        }

        // 仍在途：仅更新远端观测字段，绝不改动 bookedFilledSz / bookedFee（B-P0-1）
        order.status = detail.status;
        order.filledSz = detail.accFillSz;
        order.avgPx = detail.avgPx;
        order.fee = detail.fee;
        order.exchangeUpdatedAt = detail.uTime;
        order.updatedAt = now();
        onInflightChange?.(cmp(sz, detail.accFillSz) > 0 ? sub(sz, detail.accFillSz) : '0');
        try {
          store.recordOrderProgress(order, job);
        } catch (err) {
          triggerLedgerBlocked(err, `更新挂单 ${clOrdId} 进度写盘失败`, resolved.uid);
          return { outcome: 'attention', reason: `挂单进度写盘失败：${sanitizeErrorText(err)}` };
        }

        if (isStopRequested() || isEngineStopping() || now() >= deadline) {
          if (isStopRequested() || isEngineStopping()) stopped = true;
          else timedOut = true;

          order.status = 'canceling';
          order.updatedAt = now();
          try {
            store.recordOrderProgress(order, job);
          } catch (dbErr) {
            // 写盘失败记 ledgerBlocked，但仍必须完成撤单避免活单遗留盘口（RB2-P0-2）
            triggerLedgerBlocked(dbErr, `撤单前写盘失败（${clOrdId}）`, resolved.uid);
          }

          const cancelOutcome = await withPhaseSignal(settleTimeoutMs, async cancelSignal => {
            const cancelRes = await client.cancelOrder(
              resolved.credentials,
              { instId: OKX_EWY_INST_ID, ordId: placeRes.ordId, clOrdId },
              {
                signal: cancelSignal,
                beforeSend: () => {
                  resolved.assertStillValid();
                },
              },
            );

            if (cancelRes.kind === 'uncertain' || cancelRes.kind === 'rejected' || cancelRes.kind === 'not_sent') {
              try {
                const check = await client.queryOrder(
                  resolved.credentials,
                  { instId: OKX_EWY_INST_ID, ordId: placeRes.ordId, clOrdId },
                  cancelSignal,
                );
                if (check && check.terminal) {
                  return { kind: 'terminal' as const, detail: check };
                }
              } catch {
                // ignore
              }
              return {
                kind: 'attention' as const,
                errorMessage: cancelRes.message,
                reason: `账户「${accountLabel}」EWY 挂单 ${clOrdId} 撤单回执未决（${cancelRes.message}），转人工核单`,
              };
            }

            for (let poll = 0; poll < MAX_CANCEL_POLL_ATTEMPTS; poll++) {
              let check: OkxRemoteOrderDetail | null;
              try {
                check = await client.queryOrder(
                  resolved.credentials,
                  { instId: OKX_EWY_INST_ID, ordId: placeRes.ordId, clOrdId },
                  cancelSignal,
                );
              } catch (err) {
                return {
                  kind: 'attention' as const,
                  errorMessage: sanitizeErrorText(err),
                  reason: `撤单后查单失败：${sanitizeErrorText(err)}`,
                };
              }
              if (check && check.terminal) {
                return { kind: 'terminal' as const, detail: check };
              }
              if (poll + 1 < MAX_CANCEL_POLL_ATTEMPTS) {
                await sleep(Math.min(200, pollIntervalMs), cancelSignal);
              }
            }
            return {
              kind: 'attention' as const,
              errorMessage: '撤单后多次轮询仍未达终态',
              reason: `账户「${accountLabel}」EWY 挂单 ${clOrdId} 撤单后仍未达终态，转人工核单`,
            };
          });

          if (cancelOutcome.kind === 'attention') {
            order.status = 'uncertain';
            order.errorMessage = cancelOutcome.errorMessage;
            order.updatedAt = now();
            try { store.recordOrderProgress(order, job); } catch (dbErr) { triggerLedgerBlocked(dbErr, '撤单未收敛写盘失败', resolved.uid); }
            return { outcome: 'attention', reason: cancelOutcome.reason };
          }

          prefetchedDetail = cancelOutcome.detail;
          continue;
        }

        const waitMs = Math.min(pollIntervalMs, Math.max(1, deadline - now()));
        await sleep(waitMs, stopSignal);
      }
    } finally {
      onInflightChange?.('0');
    }
  }

  async function runSingleIocOrder(params: {
    resolved: ResolvedOkxAccount;
    accountId: string;
    accountLabel: string;
    job: OkxKoruJob;
    jobHex14: string;
    batchIndex: number;
    role: Exclude<OkxKoruOrderRole, 'mo' | 'mc'>;
    attempt: number;
    instId: OkxKoruInstId;
    side: 'buy' | 'sell';
    posMode: OkxPosMode;
    reduceOnly: boolean;
    px: string;
    sz: string;
    hedgedEwySz?: string;
    initialEwyIndexPx?: string;
  }): Promise<
    | { outcome: 'settled'; order: OkxKoruOrderRecord; filledSz: string; avgPx: string | null; fee: string }
    | { outcome: 'rejected'; order: OkxKoruOrderRecord; message: string }
    | { outcome: 'not_sent'; order: OkxKoruOrderRecord; message: string }
    | { outcome: 'attention'; reason: string }
  > {
    const {
      resolved,
      accountId,
      accountLabel,
      job,
      jobHex14,
      batchIndex,
      role,
      attempt,
      instId,
      side,
      posMode,
      reduceOnly,
      px,
      sz,
      hedgedEwySz = '0',
      initialEwyIndexPx,
    } = params;

    // RB2-P0-2：入口严检 memoryLedgerBlocked
    if (isMemoryLedgerBlocked()) {
      return { outcome: 'attention', reason: getMemoryLedgerBlockReason() ?? '账本已锁定禁止续发新单' };
    }
    const intent = instId === OKX_EWY_INST_ID
      ? (side === 'buy' ? 'open_long' : 'close_long')
      : (side === 'sell' ? 'open_short' : 'close_short');
    const posMapping = resolveOrderPosSide(posMode, intent);
    const clOrdId = formatOkxKoruClOrdId(jobHex14, role, batchIndex, attempt);
    const ts = now();
    const order: OkxKoruOrderRecord = {
      clOrdId,
      jobId: job.id,
      bindingUid: resolved.uid,
      accountId,
      accountLabel,
      uidMasked: resolved.uidMasked,
      batchIndex,
      role,
      instId,
      side,
      posSide: posMapping.posSide,
      ordType: 'ioc',
      reduceOnly,
      requestedPx: px,
      requestedSz: sz,
      remoteOrdId: null,
      status: 'prepared',
      filledSz: '0',
      bookedFilledSz: '0',
      bookedFee: '0',
      hedgedEwySz,
      avgPx: null,
      fee: '0',
      cancelSource: null,
      errorCode: null,
      errorMessage: null,
      fillsByTradeId: {},
      notFoundChecks: 0,
      firstNotFoundAt: null,
      lastNotFoundAt: null,
      sentAt: null,
      exchangeUpdatedAt: null,
      createdAt: ts,
      updatedAt: ts,
    };

    job.orders.push(order);
    job.updatedAt = ts;
    try {
      store.persistOrderIntent(job, order);
    } catch (err) {
      job.orders.pop();
      return { outcome: 'not_sent', order, message: `IOC 发单前落盘意图失败：${sanitizeErrorText(err)}` };
    }

    order.status = 'sending';
    order.sentAt = now();
    order.updatedAt = order.sentAt;
    try {
      store.recordOrderProgress(order, job);
    } catch (err) {
      order.status = 'not_sent';
      order.sentAt = null;
      order.errorMessage = `IOC 发单前更新状态失败：${sanitizeErrorText(err)}`;
      order.updatedAt = now();
      return { outcome: 'not_sent', order, message: order.errorMessage };
    }

    const placeRes = await withPhaseSignal(settleTimeoutMs, placeSignal =>
      client.placeOrder(
        resolved.credentials,
        {
          instId,
          clOrdId,
          side,
          posMode,
          posSide: posMapping.posSide,
          ordType: 'ioc',
          px,
          sz,
          reduceOnly,
        },
        {
          signal: placeSignal,
          beforeSend: () => {
            resolved.assertStillValid();
            assertWriter?.();
          },
        },
      ),
    );

    if (placeRes.kind === 'not_sent') {
      order.status = 'not_sent';
      order.errorMessage = placeRes.message;
      order.updatedAt = now();
      try { store.recordOrderProgress(order, job); } catch { /* ignore */ }
      return { outcome: 'not_sent', order, message: placeRes.message };
    }

    if (placeRes.kind === 'rejected') {
      order.status = 'rejected';
      order.errorCode = placeRes.code;
      order.errorMessage = placeRes.message;
      order.updatedAt = now();
      try {
        store.recordOrderProgress(order, job);
      } catch (err) {
        triggerLedgerBlocked(err, `记录被拒 IOC 订单 ${clOrdId} 失败`, resolved.uid);
        return { outcome: 'attention', reason: `记录被拒 IOC 订单写盘失败：${sanitizeErrorText(err)}` };
      }
      return { outcome: 'rejected', order, message: placeRes.message };
    }

    if (placeRes.kind === 'uncertain') {
      order.status = 'uncertain';
      order.errorCode = placeRes.code ?? null;
      order.errorMessage = placeRes.message;
      order.updatedAt = now();
      try {
        store.recordOrderProgress(order, job);
      } catch (err) {
        triggerLedgerBlocked(err, `记录未决 IOC 订单 ${clOrdId} 失败`, resolved.uid);
      }
      return { outcome: 'attention', reason: `账户「${accountLabel}」${instId} 限价 IOC 下单回执不确定（${placeRes.message}），禁止重发，请按 clOrdId=${clOrdId} 核单` };
    }

    order.remoteOrdId = placeRes.ordId;
    order.status = 'working';
    order.updatedAt = now();
    try {
      store.recordOrderProgress(order, job);
    } catch (err) {
      triggerLedgerBlocked(err, `IOC 订单 ${clOrdId} 受理后写盘失败`, resolved.uid);
      return { outcome: 'attention', reason: `IOC 订单受理后写盘失败：${sanitizeErrorText(err)}` };
    }

    let detail: OkxRemoteOrderDetail | null = null;
    try {
      detail = await withPhaseSignal(settleTimeoutMs, querySignal =>
        client.queryOrder(
          resolved.credentials,
          { instId, ordId: placeRes.ordId, clOrdId },
          querySignal,
        ),
      );
    } catch (err) {
      order.status = 'uncertain';
      order.errorMessage = sanitizeErrorText(err);
      order.updatedAt = now();
      try { store.recordOrderProgress(order, job); } catch (dbErr) { triggerLedgerBlocked(dbErr, 'IOC 查单异常写盘失败', resolved.uid); }
      return { outcome: 'attention', reason: `账户「${accountLabel}」${instId} IOC 订单 ${clOrdId} 查单异常：${sanitizeErrorText(err)}` };
    }

    if (detail === null) {
      order.status = 'uncertain';
      order.errorMessage = 'IOC 受理后查单返回 51603';
      order.updatedAt = now();
      try { store.recordOrderProgress(order, job); } catch (dbErr) { triggerLedgerBlocked(dbErr, 'IOC 51603 写盘失败', resolved.uid); }
      return { outcome: 'attention', reason: `账户「${accountLabel}」${instId} IOC 订单 ${clOrdId} 受理后查无记录（51603），转人工核单` };
    }

    if (!detail.terminal) {
      await withPhaseSignal(settleTimeoutMs, cancelSignal =>
        client.cancelOrder(
          resolved.credentials,
          { instId, ordId: placeRes.ordId, clOrdId },
          {
            signal: cancelSignal,
            beforeSend: () => {
              resolved.assertStillValid();
            },
          },
        ),
      );
      let afterCancel: OkxRemoteOrderDetail | null = null;
      let synced = false;
      try {
        afterCancel = await withPhaseSignal(settleTimeoutMs, querySignal =>
          client.queryOrder(
            resolved.credentials,
            { instId, ordId: placeRes.ordId, clOrdId },
            querySignal,
          ),
        );
        if (afterCancel) {
          await withPhaseSignal(settleTimeoutMs, fillsSignal =>
            syncOrderDetailAndFills(resolved, order, afterCancel!, fillsSignal),
          );
          synced = true;
        }
      } catch (err) {
        // RB2-P0-1：查单或成交明细同步失败置 uncertain，绝不以空成交写入终态导致后续 reconcile 漏单
        order.status = 'uncertain';
        order.errorMessage = sanitizeErrorText(err);
        order.updatedAt = now();
        try {
          store.recordOrderProgress(order, job);
        } catch (dbErr) {
          triggerLedgerBlocked(dbErr, `IOC 异常撤单同步失败后写盘失败（${clOrdId}）`, resolved.uid);
        }
      }
      if (synced) {
        try {
          bookOrderFillDeltaInTx({
            order,
            job,
            bindingUid: resolved.uid,
            accountId,
            accountSource: resolved.source,
            posMode,
            initialEwyIndexPx,
            updateJobCompletedQty: true,
          });
        } catch (dbErr) {
          triggerLedgerBlocked(dbErr, `IOC 异常撤单后成交写盘失败（${clOrdId}）`, resolved.uid);
        }
      } else if (!afterCancel && order.status !== 'uncertain') {
        order.status = 'uncertain';
        order.errorMessage = 'IOC 异常撤单后查单返回 51603';
        order.updatedAt = now();
        try {
          store.recordOrderProgress(order, job);
        } catch (dbErr) {
          triggerLedgerBlocked(dbErr, `IOC 异常撤单后 51603 写盘失败（${clOrdId}）`, resolved.uid);
        }
      }
      return {
        outcome: 'attention',
        reason: `账户「${accountLabel}」${instId} IOC 订单 ${clOrdId} 异常返回非终态（state=${detail.state}，non_ioc），已尝试撤单并停发续批，转人工核单`,
      };
    }

    try {
      await withPhaseSignal(settleTimeoutMs, fillsSignal =>
        syncOrderDetailAndFills(resolved, order, detail!, fillsSignal),
      );
    } catch (err) {
      order.status = 'uncertain';
      order.errorMessage = sanitizeErrorText(err);
      order.updatedAt = now();
      try { store.recordOrderProgress(order, job); } catch (dbErr) { triggerLedgerBlocked(dbErr, 'IOC 同步成交写盘失败', resolved.uid); }
      return { outcome: 'attention', reason: `账户「${accountLabel}」${instId} IOC 订单 ${clOrdId} 成交明细核对失败：${sanitizeErrorText(err)}` };
    }

    if (detail.nonIocCanceled && isZero(order.filledSz)) {
      order.errorMessage = `非 IOC 原因撤单（cancelSource=${detail.cancelSource ?? detail.state}，non_ioc）`;
      try { store.recordOrderProgress(order, job); } catch (dbErr) { triggerLedgerBlocked(dbErr, 'non_ioc 写盘失败', resolved.uid); }
      return {
        outcome: 'attention',
        reason: `账户「${accountLabel}」${instId} IOC 订单 ${clOrdId} 因非 IOC 原因被撤（non_ioc，cancelSource=${detail.cancelSource ?? detail.state}），停发续批转人工核单`,
      };
    }

    try {
      bookOrderFillDeltaInTx({
        order,
        job,
        bindingUid: resolved.uid,
        accountId,
        accountSource: resolved.source,
        posMode,
        initialEwyIndexPx,
        updateJobCompletedQty: true,
      });
    } catch (err) {
      triggerLedgerBlocked(err, `IOC 订单 ${clOrdId} 成交写盘失败`, resolved.uid);
      return { outcome: 'attention', reason: `IOC 成交写盘失败：${sanitizeErrorText(err)}` };
    }
    // RB2-P0-2：返回 'settled' 前双检 memoryLedgerBlocked
    if (isMemoryLedgerBlocked()) {
      return { outcome: 'attention', reason: getMemoryLedgerBlockReason() ?? '账本已锁定禁止续发新单' };
    }

    return {
      outcome: 'settled',
      order,
      filledSz: order.filledSz,
      avgPx: order.avgPx,
      fee: order.fee,
    };
  }

  return {
    syncOrderDetailAndFills,
    verifyOrderSettledWithL234Barrier,
    bookOrderFillDeltaInTx,
    preflightRemoteState,
    runSinglePostOnlyOrder,
    runSingleIocOrder,
  };
}
