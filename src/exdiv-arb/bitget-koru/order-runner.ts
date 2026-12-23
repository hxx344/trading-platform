// 统一订单执行与核清器（R3 核心资金链路，零循环依赖）。
// 完整实现：
// - 下单层二次强方向守卫（严禁 Bitget 开空 KORU / 对手所开多 KORU）；
// - 发单前原子落盘意图，发单后 SQLite 写盘失败立即触发 ledgerBlocked 全模块锁停；
// - bookedFilledQty / bookedFee 同事务增量入账，防止重复记账；
// - Post-Only 有界追价 + 撤余 + L234 零挂单屏障（<=5 次 / l234WindowMs，全字段核验）；
// - L093 查单报错重置连续查无计数；L039 3 次干净查无且满 l039MissWindowMs 才结清；
// - OKX 多号池单令牌轮转（水位最低优先）与同主号 SMP「先减后加」排程。
import { anySignal } from '../../any-signal.mjs';
import { add, cmp, fromUnits, isZero, mul, sub, units } from '../../decimal.ts';
import { sanitizeErrorText } from '../types.ts';
import { maskUid, type ResolvedAccountCredentials } from './accounts.ts';
import type { RemoteOrderDetailInfo, RemotePendingOrderInfo, VenuePrivateClient } from './clients.ts';
import { assertAllowedDirection, signedNumberToDecimal } from './pricing.ts';
import {
  defaultAccountPositionRecord,
  hasAnyOwnedQty,
  type BitgetKoruAccountPositionRecord,
  type BitgetKoruPoolAccountRecord,
  type BitgetKoruStore,
} from './store.ts';
import {
  KORU_SYMBOL,
  formatBitgetKoruClOrdId,
  type BinanceAccountMode,
  type BitgetKoruJob,
  type BitgetKoruOrderFill,
  type BitgetKoruOrderRecord,
  type BitgetKoruOrderRole,
  type BitgetKoruSettledBarrier,
  type BitgetKoruSymbol,
  type BitgetKoruVenue,
} from './types.ts';

export const L234_MAX_CHECKS = 5;
export const L234_DEFAULT_WINDOW_MS = 10_000;
export const L039_MIN_CLEAN_MISSES = 3;
export const L039_DEFAULT_MISS_WINDOW_MS = 120_000;

const round6 = (v: number): number => Math.round(v * 1_000_000) / 1_000_000;

export function maskOrderForView(order: BitgetKoruOrderRecord): BitgetKoruOrderRecord {
  const { uid, ...rest } = order;
  const uidMasked = order.uidMasked ?? (uid ? (maskUid(order.venue, uid) ?? '***') : undefined);
  return {
    ...rest,
    ...(uidMasked !== undefined ? { uidMasked } : {}),
  };
}

export function maskJobForView(job: BitgetKoruJob): BitgetKoruJob {
  return {
    ...job,
    orders: job.orders.map(maskOrderForView),
  };
}

export async function withPhaseSignal<T>(
  timeoutMs: number,
  fn: (signal: AbortSignal) => Promise<T>,
  extras: readonly (AbortSignal | null | undefined)[] = [],
): Promise<T> {
  const ctrl = new AbortController();
  const sig = anySignal([ctrl.signal, ...extras], timeoutMs);
  try {
    return await fn(sig);
  } finally {
    ctrl.abort();
  }
}

export function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise<void>(resolve => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    (timer as { unref?: () => void }).unref?.();
  });
}

function weightedAvgPrice(oldQty: string, oldAvg: string | null, addQty: string, addAvg: string): string {
  const oq = units(oldQty);
  const aq = units(addQty);
  const total = oq + aq;
  if (total <= 0n) return addAvg;
  if (oq <= 0n || !oldAvg) return addAvg;
  return fromUnits((oq * units(oldAvg) + aq * units(addAvg)) / total);
}

export function mergeFills(order: BitgetKoruOrderRecord, fills: readonly BitgetKoruOrderFill[]): void {
  for (const fill of fills) {
    const prev = order.fillsByTradeId[fill.tradeId];
    if (prev) {
      if (prev.ordId !== fill.ordId || cmp(prev.qty, fill.qty) !== 0 || cmp(prev.price, fill.price) !== 0) {
        throw new Error(`成交证据冲突：tradeId=${fill.tradeId}`);
      }
    } else {
      order.fillsByTradeId[fill.tradeId] = { ...fill };
    }
  }
}

export function summarizeFills(fillsByTradeId: Record<string, BitgetKoruOrderFill>): {
  totalQty: string;
  avgPx: string | null;
  totalFee: string;
} {
  let qtyU = 0n;
  let pxNum = 0n;
  let feeU = 0n;
  for (const f of Object.values(fillsByTradeId)) {
    const q = units(f.qty);
    qtyU += q;
    pxNum += q * units(f.price);
    feeU += units(f.fee);
  }
  return {
    totalQty: fromUnits(qtyU),
    avgPx: qtyU > 0n ? fromUnits(pxNum / qtyU) : null,
    totalFee: fromUnits(feeU),
  };
}

/**
 * 增量入账到模块归属持仓（同事务配合 bookedFilledQty / bookedFee 使用，绝不重复记账）。
 * 注意：三所统一约定 fee 为负数扣费、正数返佣，故净手续费支出 = -feeDelta。
 */
export function applyFillDeltaToOwnedPosition(
  pos: BitgetKoruAccountPositionRecord,
  params: {
    symbol: BitgetKoruSymbol;
    side: 'buy' | 'sell';
    reduceOnly: boolean;
    deltaQty: string;
    avgPx: string;
    feeDelta: string;
    nowMs: number;
  },
): void {
  const noQty = isZero(params.deltaQty);
  const noFee = isZero(params.feeDelta);
  if (noQty && noFee) return;
  if (!noFee) {
    // 使用精确十进制累加净手续费支出（fee 为负数扣费、正数返佣，故支出 = -feeDelta）
    const feeExpenseDelta = sub('0', params.feeDelta);
    const nextFees = Number(add(signedNumberToDecimal(pos.feesUsd), feeExpenseDelta));
    if (Number.isFinite(nextFees)) {
      pos.feesUsd = round6(nextFees);
    }
  }
  if (!noQty) {
    const curQty = pos.ownedQtyBySymbol[params.symbol] ?? '0';
    const curAvg = pos.avgPxBySymbol[params.symbol] ?? null;
    // 本策略方向固定：Bitget 多 KORU / 空 Hynix；对手所 空 KORU / 多 Hynix
    const isOpening = !params.reduceOnly;
    if (isOpening) {
      pos.avgPxBySymbol[params.symbol] = weightedAvgPrice(curQty, curAvg, params.deltaQty, params.avgPx);
      pos.ownedQtyBySymbol[params.symbol] = add(curQty, params.deltaQty);
      if (pos.status === 'flat') {
        pos.status = 'open';
        pos.openedAt = pos.openedAt ?? params.nowMs;
        pos.closedAt = null;
      }
    } else {
      if (curAvg) {
        const isClosingLong = params.side === 'sell';
        const diff = isClosingLong ? sub(params.avgPx, curAvg) : sub(curAvg, params.avgPx);
        const pnlDelta = mul(diff, params.deltaQty);
        const nextPnl = Number(add(signedNumberToDecimal(pos.realizedPnlUsd), pnlDelta));
        if (Number.isFinite(nextPnl)) pos.realizedPnlUsd = round6(nextPnl);
      }
      const nextQty = cmp(curQty, params.deltaQty) > 0 ? sub(curQty, params.deltaQty) : '0';
      pos.ownedQtyBySymbol[params.symbol] = nextQty;
      if (isZero(nextQty)) pos.avgPxBySymbol[params.symbol] = null;
      if (!hasAnyOwnedQty(pos) && pos.status !== 'attention') {
        pos.status = 'flat';
        pos.closedAt = params.nowMs;
      }
    }
  }
  pos.revision += 1;
  pos.updatedAt = params.nowMs;
}

/** 清理过期的 L234 零挂单屏障记录，防止 settledOrderBarriers 无限膨胀。 */
function pruneExpiredBarriers(pos: BitgetKoruAccountPositionRecord, nowMs: number, windowMs: number): boolean {
  let pruned = false;
  for (const [k, b] of Object.entries(pos.settledOrderBarriers)) {
    if (nowMs - b.settledAt > windowMs) {
      delete pos.settledOrderBarriers[k];
      pruned = true;
    }
  }
  return pruned;
}

/** 统一发单后写盘辅助函数：任一 SQLite 写盘异常均触发全模块 ledgerBlocked。 */
function persistPostSend(
  deps: OrderRunnerDeps,
  account: ResolvedAccountCredentials,
  order: BitgetKoruOrderRecord,
  job: BitgetKoruJob,
  pos?: BitgetKoruAccountPositionRecord,
  label = '发单后写盘',
): void {
  try {
    deps.store.recordOrderProgress(order, job, pos);
  } catch (err) {
    const reason = `${label}失败（已锁停全模块）：${sanitizeErrorText(err)}`;
    deps.onLedgerBlocked(`${account.venue}:${account.uid}`, reason);
    throw err;
  }
}

function savePositionPostSend(
  deps: OrderRunnerDeps,
  account: ResolvedAccountCredentials,
  pos: BitgetKoruAccountPositionRecord,
  label = '持仓屏障写盘',
): void {
  try {
    deps.store.saveAccountPosition(pos);
  } catch (err) {
    const reason = `${label}失败（已锁停全模块）：${sanitizeErrorText(err)}`;
    deps.onLedgerBlocked(`${account.venue}:${account.uid}`, reason);
    throw err;
  }
}

/** L234 全字段严格核验：判断挂单列表里滞留的条目是否严格等于刚结清的本单。 */
export function matchesSettledBarrier(
  pending: RemotePendingOrderInfo,
  barrier: BitgetKoruSettledBarrier,
  nowMs: number,
  windowMs: number,
): boolean {
  if (nowMs - barrier.settledAt > windowMs) return false;
  if (pending.isAlgo) return false;
  if (pending.venue !== barrier.venue) return false;
  if (pending.symbol !== barrier.symbol) return false;
  if (pending.clOrdId !== barrier.clOrdId) return false;
  if (barrier.remoteOrdId && pending.ordId !== barrier.remoteOrdId) return false;
  if (pending.side !== barrier.side) return false;
  if (pending.reduceOnly !== barrier.reduceOnly) return false;
  const normType = (t: string): string => {
    const low = t.toLowerCase();
    if (low === 'post_only' || low === 'gtx' || low === 'limit' || low === 'ioc') return 'limit';
    return low;
  };
  if (normType(pending.orderType) !== normType(barrier.orderType)) return false;
  const normTif = (t: string): string => {
    const low = t.toLowerCase();
    if (low === 'gtx' || low === 'post_only') return 'post_only';
    return low;
  };
  if (normTif(pending.tif) !== normTif(barrier.tif)) return false;
  try {
    if (cmp(pending.qty, barrier.qty) !== 0) return false;
    if (cmp(pending.price, barrier.price) !== 0) return false;
  } catch {
    return false;
  }
  return true;
}

export interface OrderRunnerDeps {
  store: BitgetKoruStore;
  now: () => number;
  getClient: (venue: BitgetKoruVenue) => VenuePrivateClient;
  onLedgerBlocked: (uid: string, reason: string) => void;
  settleTimeoutMs: number;
  l234WindowMs: number;
  l039MissWindowMs: number;
  chaseWaitMs: number;
  maxChaseAttempts: number;
}

export interface ExecuteOrderResult {
  status: 'settled' | 'uncertain' | 'rejected' | 'not_sent' | 'attention';
  order: BitgetKoruOrderRecord;
  filledQty: string;
  avgPx: string | null;
  postOnlyRejected: boolean;
  message: string | null;
}

/** 获取或创建账户模块归属持仓记录。 */
export function ensureAccountPosition(
  store: BitgetKoruStore,
  account: ResolvedAccountCredentials,
  nowMs: number,
): BitgetKoruAccountPositionRecord {
  return store.getAccountPosition(account.venue, account.uid)
    ?? defaultAccountPositionRecord(account.venue, account.uid, account.accountId, account.source, nowMs);
}

/**
 * 同事务增量入账：根据 order.filledQty/fee 与 bookedFilledQty/bookedFee 差值原子更新持仓与订单。
 * 发单后写盘失败触发 onLedgerBlocked，严禁吞错！
 */
function commitOrderFillProgress(
  deps: OrderRunnerDeps,
  job: BitgetKoruJob,
  order: BitgetKoruOrderRecord,
  account: ResolvedAccountCredentials,
  barrier?: BitgetKoruSettledBarrier,
): void {
  const t = deps.now();
  const pos = ensureAccountPosition(deps.store, account, t);
  pruneExpiredBarriers(pos, t, deps.l234WindowMs);
  const qtyDelta = cmp(order.filledQty, order.bookedFilledQty) > 0
    ? sub(order.filledQty, order.bookedFilledQty)
    : '0';
  const feeDelta = sub(order.fee, order.bookedFee);
  if (!isZero(qtyDelta) || !isZero(feeDelta)) {
    applyFillDeltaToOwnedPosition(pos, {
      symbol: order.symbol,
      side: order.side,
      reduceOnly: order.reduceOnly,
      deltaQty: qtyDelta,
      avgPx: order.avgPx ?? order.price,
      feeDelta,
      nowMs: t,
    });
    order.bookedFilledQty = order.filledQty;
    order.bookedFee = order.fee;
  }
  if (barrier) {
    pos.settledOrderBarriers[barrier.clOrdId] = barrier;
  }
  order.updatedAt = t;
  job.updatedAt = t;
  persistPostSend(deps, account, order, job, pos, '成交流水增量入账');
}

/**
 * L234 零挂单屏障：
 * 订单终态落盘后读远端挂单，若滞留的挂单严格全字段匹配刚刚结清的本单且仍在 10s 窗口内，
 * 做最多 5 次有界退避重读；任何陌生挂单、条件单、字段不符或超窗立即返回 attention（0 重试）。
 */
export async function verifyL234ZeroPendingBarrier(
  deps: OrderRunnerDeps,
  account: ResolvedAccountCredentials,
  symbol: BitgetKoruSymbol,
  justSettled: BitgetKoruSettledBarrier | null,
  signal: AbortSignal,
): Promise<{ ok: boolean; reason: string | null }> {
  const client = deps.getClient(account.venue);
  const mode: BinanceAccountMode | undefined = account.venue === 'binance'
    ? (account.accountMode === 'portfolio-margin' ? 'portfolio-margin' : 'standard')
    : undefined;
  const pos = ensureAccountPosition(deps.store, account, deps.now());

  for (let attempt = 0; attempt < L234_MAX_CHECKS; attempt++) {
    let pending: { orders: RemotePendingOrderInfo[]; algos: RemotePendingOrderInfo[] };
    try {
      pending = await withPhaseSignal(
        deps.settleTimeoutMs,
        sig => client.readPendingOrders(account.credentials, sig, mode),
        [signal],
      );
    } catch (err) {
      return { ok: false, reason: `L234 挂单屏障读取失败：${sanitizeErrorText(err)}` };
    }
    const targetAlgos = pending.algos.filter(a => a.symbol === symbol);
    if (targetAlgos.length > 0) {
      return { ok: false, reason: `L234 检测到陌生条件单滞留（${symbol} 共 ${targetAlgos.length} 笔）` };
    }
    const targetOrders = pending.orders.filter(o => o.symbol === symbol);
    if (targetOrders.length === 0) {
      const tNow = deps.now();
      const pruned = pruneExpiredBarriers(pos, tNow, deps.l234WindowMs);
      const removedJust = Boolean(justSettled && pos.settledOrderBarriers[justSettled.clOrdId]);
      if (justSettled && pos.settledOrderBarriers[justSettled.clOrdId]) {
        delete pos.settledOrderBarriers[justSettled.clOrdId];
      }
      if (pruned || removedJust) {
        pos.updatedAt = tNow;
        savePositionPostSend(deps, account, pos, 'L234 屏障清理');
      }
      return { ok: true, reason: null };
    }

    const t = deps.now();
    const allMatchSettled = targetOrders.every(o =>
      (justSettled && matchesSettledBarrier(o, justSettled, t, deps.l234WindowMs))
      || Object.values(pos.settledOrderBarriers).some(b => matchesSettledBarrier(o, b, t, deps.l234WindowMs)),
    );
    if (!allMatchSettled) {
      return { ok: false, reason: `L234 检测到不匹配或陌生挂单滞留（${symbol} 共 ${targetOrders.length} 笔，0 重试转人工）` };
    }
    if (attempt < L234_MAX_CHECKS - 1) {
      await sleepAbortable(Math.min(500, Math.max(50, Math.floor(deps.l234WindowMs / 10))), signal);
    }
  }
  return { ok: false, reason: `L234 刚结清本单在 ${L234_MAX_CHECKS} 次重读后仍滞留挂单列表` };
}

/**
 * 执行单笔委托（发单前落盘意图 → 下单 → 轮询/撤单 → 成交核验 → 增量入账 → L234 屏障）。
 */
export async function executeSingleOrder(
  deps: OrderRunnerDeps,
  params: {
    job: BitgetKoruJob;
    jobHex12: string;
    role: BitgetKoruOrderRole;
    seq: number;
    attempt: number;
    account: ResolvedAccountCredentials;
    symbol: BitgetKoruSymbol;
    side: 'buy' | 'sell';
    orderType: 'post_only' | 'ioc';
    price: string;
    qty: string;
    reduceOnly: boolean;
    signal: AbortSignal;
    waitMsBeforeCancel?: number;
    beforeSendGuard?: () => void;
    checkLedgerBlocked: () => boolean;
  },
): Promise<ExecuteOrderResult> {
  // 二次硬方向守卫（下单层绝不可绕过）
  assertAllowedDirection(params.account.venue, params.symbol, params.side, params.reduceOnly);

  if (params.checkLedgerBlocked()) {
    throw new Error('账本已锁停（ledgerBlocked），禁止发新单');
  }

  const client = deps.getClient(params.account.venue);
  const mode: BinanceAccountMode | undefined = params.account.venue === 'binance'
    ? (params.account.accountMode === 'portfolio-margin' ? 'portfolio-margin' : 'standard')
    : undefined;
  const clOrdId = formatBitgetKoruClOrdId(params.jobHex12, params.role, params.seq, params.attempt);
  const t0 = deps.now();

  const order: BitgetKoruOrderRecord = {
    clOrdId,
    jobId: params.job.id,
    venue: params.account.venue,
    accountId: params.account.accountId,
    uid: params.account.uid,
    uidMasked: params.account.uidMasked,
    role: params.role,
    symbol: params.symbol,
    side: params.side,
    orderType: params.orderType,
    reduceOnly: params.reduceOnly,
    price: params.price,
    qty: params.qty,
    remoteOrdId: null,
    status: 'intent',
    filledQty: '0',
    avgPx: null,
    fee: '0',
    bookedFilledQty: '0',
    bookedFee: '0',
    fillsByTradeId: {},
    lastPossibleSendAt: null,
    consecutiveMisses: 0,
    lastError: null,
    createdAt: t0,
    updatedAt: t0,
  };
  params.job.orders.push(order);

  // 1) 发单前同步落盘意图（写盘失败 = 零发单）
  deps.store.persistOrderIntent(params.job, order);

  // 2) 记录最近可能发送时间并下单
  order.lastPossibleSendAt = deps.now();
  const outcome = await withPhaseSignal(
    deps.settleTimeoutMs,
    sig => client.placeOrder(
      params.account.credentials,
      {
        symbol: params.symbol,
        clOrdId,
        side: params.side,
        orderType: params.orderType,
        price: params.price,
        qty: params.qty,
        reduceOnly: params.reduceOnly,
        posMode: params.account.posMode,
      },
      { signal: sig, beforeSend: params.beforeSendGuard, mode },
    ),
    [params.signal],
  ).catch((err): { kind: 'uncertain'; message: string } => ({
    kind: 'uncertain',
    message: sanitizeErrorText(err),
  }));

  if (outcome.kind === 'not-sent') {
    order.status = 'not_sent';
    order.lastError = outcome.message;
    order.updatedAt = deps.now();
    persistPostSend(deps, params.account, order, params.job, undefined, '未发送回执');
    return { status: 'not_sent', order, filledQty: '0', avgPx: null, postOnlyRejected: false, message: outcome.message };
  }

  if (outcome.kind === 'rejected') {
    order.status = 'rejected';
    order.lastError = outcome.message;
    order.updatedAt = deps.now();
    persistPostSend(deps, params.account, order, params.job, undefined, '发单拒单后写盘');
    return {
      status: 'rejected',
      order,
      filledQty: '0',
      avgPx: null,
      postOnlyRejected: outcome.postOnlyRejected,
      message: outcome.message,
    };
  }

  if (outcome.kind === 'uncertain') {
    order.status = 'uncertain';
    order.lastError = outcome.message;
    order.updatedAt = deps.now();
    persistPostSend(deps, params.account, order, params.job, undefined, '发单未知后写盘');
    // 发单未知立即标记关注，不盲目重发（L039）
    return { status: 'uncertain', order, filledQty: '0', avgPx: null, postOnlyRejected: false, message: outcome.message };
  }

  // accepted
  order.remoteOrdId = outcome.ordId || null;
  order.status = 'working';
  order.updatedAt = deps.now();
  persistPostSend(deps, params.account, order, params.job, undefined, '受理回执写盘');

  // 3) 等候成交窗（Post-Only 给挂单时间；IOC 立即核单）
  if (params.orderType === 'post_only' && (params.waitMsBeforeCancel ?? 0) > 0) {
    await sleepAbortable(params.waitMsBeforeCancel!, params.signal);
  }

  // 4) 查询原单，若未终态且为 Post-Only 则主动撤余
  let detail: RemoteOrderDetailInfo | null = null;
  try {
    detail = await withPhaseSignal(
      deps.settleTimeoutMs,
      sig => client.queryOrder(params.account.credentials, { symbol: params.symbol, ordId: order.remoteOrdId, clOrdId }, sig, mode),
      [params.signal],
    );
  } catch (err) {
    order.status = 'uncertain';
    order.lastError = `查单失败：${sanitizeErrorText(err)}`;
    order.updatedAt = deps.now();
    persistPostSend(deps, params.account, order, params.job, undefined, '查单异常写盘');
    return { status: 'uncertain', order, filledQty: order.filledQty, avgPx: order.avgPx, postOnlyRejected: false, message: order.lastError };
  }

  if (detail && !detail.terminal) {
    order.remoteOrdId = detail.ordId || order.remoteOrdId;
    const cancelRes = await withPhaseSignal(
      deps.settleTimeoutMs,
      sig => client.cancelOrder(
        params.account.credentials,
        { symbol: params.symbol, ordId: order.remoteOrdId, clOrdId },
        { signal: sig, mode },
      ),
      [params.signal],
    ).catch((err): { kind: 'uncertain'; message: string } => ({ kind: 'uncertain', message: sanitizeErrorText(err) }));

    if (cancelRes.kind === 'uncertain' || cancelRes.kind === 'rejected') {
      order.status = 'uncertain';
      order.lastError = `撤余未确认：${cancelRes.message}`;
      order.updatedAt = deps.now();
      persistPostSend(deps, params.account, order, params.job, undefined, '撤余未确认写盘');
      return { status: 'uncertain', order, filledQty: order.filledQty, avgPx: order.avgPx, postOnlyRejected: false, message: order.lastError };
    }

    // 撤余后再次查询终态
    for (let i = 0; i < 4; i++) {
      try {
        detail = await withPhaseSignal(
          deps.settleTimeoutMs,
          sig => client.queryOrder(params.account.credentials, { symbol: params.symbol, ordId: order.remoteOrdId, clOrdId }, sig, mode),
          [params.signal],
        );
      } catch (err) {
        order.status = 'uncertain';
        order.lastError = `撤余后查单失败：${sanitizeErrorText(err)}`;
        order.updatedAt = deps.now();
        persistPostSend(deps, params.account, order, params.job, undefined, '撤余后查单异常写盘');
        return { status: 'uncertain', order, filledQty: order.filledQty, avgPx: order.avgPx, postOnlyRejected: false, message: order.lastError };
      }
      if (detail?.terminal) break;
      await sleepAbortable(50, params.signal);
    }
  }

  if (!detail || !detail.terminal) {
    order.status = 'uncertain';
    order.lastError = detail ? '委托在撤余后仍未进入终态' : '受理后查单返回查无（L039 转待核）';
    order.updatedAt = deps.now();
    persistPostSend(deps, params.account, order, params.job, undefined, '未终态写盘');
    return { status: 'uncertain', order, filledQty: order.filledQty, avgPx: order.avgPx, postOnlyRejected: false, message: order.lastError };
  }

  // 5) 拒绝成交量回退，并核验逐笔成交明细（L093/L212）
  if (cmp(detail.filledQty, order.bookedFilledQty) < 0 || cmp(detail.filledQty, order.filledQty) < 0) {
    order.status = 'uncertain';
    order.lastError = `远端回报成交量（${detail.filledQty}）低于已记录值（${order.filledQty}），拒绝回退并转待核`;
    order.updatedAt = deps.now();
    persistPostSend(deps, params.account, order, params.job, undefined, '成交量回退拦截写盘');
    return { status: 'uncertain', order, filledQty: order.filledQty, avgPx: order.avgPx, postOnlyRejected: false, message: order.lastError };
  }

  order.remoteOrdId = detail.ordId || order.remoteOrdId;
  let nextFilledQty = detail.filledQty;
  let nextAvgPx = detail.avgPx;
  let nextFee = detail.fee;

  if (!isZero(detail.filledQty)) {
    if (!order.remoteOrdId) {
      order.status = 'uncertain';
      order.lastError = `委托详情显示已成交 ${detail.filledQty} 但缺少 remoteOrdId，无法核验成交明细（L212）`;
      order.updatedAt = deps.now();
      persistPostSend(deps, params.account, order, params.job, undefined, '缺单号待核写盘');
      return { status: 'uncertain', order, filledQty: order.filledQty, avgPx: order.avgPx, postOnlyRejected: false, message: order.lastError };
    }
    try {
      const fills = await withPhaseSignal(
        deps.settleTimeoutMs,
        sig => client.readOrderFills(params.account.credentials, { symbol: params.symbol, ordId: order.remoteOrdId! }, sig, mode),
        [params.signal],
      );
      if (fills.length === 0) {
        order.status = 'uncertain';
        order.lastError = `成交明细为空但委托详情显示已成交 ${detail.filledQty}（L212 证据不足，转待核）`;
        order.updatedAt = deps.now();
        persistPostSend(deps, params.account, order, params.job, undefined, '空成交明细待核写盘');
        return { status: 'uncertain', order, filledQty: order.filledQty, avgPx: order.avgPx, postOnlyRejected: false, message: order.lastError };
      }
      mergeFills(order, fills);
      const sum = summarizeFills(order.fillsByTradeId);
      if (cmp(sum.totalQty, detail.filledQty) !== 0 || cmp(sum.totalQty, order.bookedFilledQty) < 0) {
        order.status = 'uncertain';
        order.lastError = `成交明细总量（${sum.totalQty}）与委托详情（${detail.filledQty}）不一致（L212）`;
        order.updatedAt = deps.now();
        persistPostSend(deps, params.account, order, params.job, undefined, '成交总量冲突写盘');
        return { status: 'uncertain', order, filledQty: order.filledQty, avgPx: order.avgPx, postOnlyRejected: false, message: order.lastError };
      }
      nextFilledQty = sum.totalQty;
      nextAvgPx = sum.avgPx ?? detail.avgPx;
      nextFee = sum.totalFee;
    } catch (err) {
      order.status = 'uncertain';
      order.lastError = `成交明细读取失败：${sanitizeErrorText(err)}`;
      order.updatedAt = deps.now();
      persistPostSend(deps, params.account, order, params.job, undefined, '成交明细异常写盘');
      return { status: 'uncertain', order, filledQty: order.filledQty, avgPx: order.avgPx, postOnlyRejected: false, message: order.lastError };
    }
  }

  order.filledQty = nextFilledQty;
  order.avgPx = nextAvgPx;
  order.fee = nextFee;
  order.status = detail.status;

  // 6) 同事务增量入账 + 写入 L234 屏障记录
  const barrier: BitgetKoruSettledBarrier = {
    clOrdId: order.clOrdId,
    remoteOrdId: order.remoteOrdId,
    venue: order.venue,
    uid: params.account.uid,
    symbol: order.symbol,
    side: order.side,
    reduceOnly: order.reduceOnly,
    orderType: order.orderType,
    tif: order.orderType,
    qty: order.qty,
    price: order.price,
    settledAt: deps.now(),
  };
  commitOrderFillProgress(deps, params.job, order, params.account, barrier);

  if (params.checkLedgerBlocked()) {
    throw new Error('账本已锁停（ledgerBlocked）');
  }

  // 7) L234 零挂单屏障
  const l234 = await verifyL234ZeroPendingBarrier(deps, params.account, order.symbol, barrier, params.signal);
  if (!l234.ok) {
    return { status: 'attention', order, filledQty: order.filledQty, avgPx: order.avgPx, postOnlyRejected: false, message: l234.reason };
  }

  return {
    status: 'settled',
    order,
    filledQty: order.filledQty,
    avgPx: order.avgPx,
    postOnlyRejected: false,
    message: null,
  };
}

/**
 * L039 + L093 未决单核清：
 * - 查单报错必须将 consecutiveMisses 重置为 0（L093）；
 * - 必须连续 >= 3 次干净查无且距 lastPossibleSendAt >= l039MissWindowMs（120s）才判 not_found_cleared；
 * - 若查得终态则合并成交并增量入账（绝不重复记账）。
 */
export async function reconcileUncertainOrder(
  deps: OrderRunnerDeps,
  job: BitgetKoruJob,
  order: BitgetKoruOrderRecord,
  account: ResolvedAccountCredentials,
  signal: AbortSignal,
  knownExternalQty = '0',
): Promise<{ status: 'cleared' | 'settled' | 'still_working' | 'error'; message: string }> {
  const client = deps.getClient(account.venue);
  const mode: BinanceAccountMode | undefined = account.venue === 'binance'
    ? (account.accountMode === 'portfolio-margin' ? 'portfolio-margin' : 'standard')
    : undefined;

  let detail: RemoteOrderDetailInfo | null;
  try {
    detail = await withPhaseSignal(
      deps.settleTimeoutMs,
      sig => client.queryOrder(account.credentials, { symbol: order.symbol, ordId: order.remoteOrdId, clOrdId: order.clOrdId }, sig, mode),
      [signal],
    );
  } catch (err) {
    // L093：查单报错必须重置连续查无计数！
    order.consecutiveMisses = 0;
    order.lastError = `核单查询失败（已清零查无计数）：${sanitizeErrorText(err)}`;
    order.updatedAt = deps.now();
    persistPostSend(deps, account, order, job, undefined, '核单查询异常写盘');
    return { status: 'error', message: order.lastError };
  }

  if (detail === null) {
    order.consecutiveMisses = (order.consecutiveMisses ?? 0) + 1;
    const elapsed = deps.now() - (order.lastPossibleSendAt ?? order.createdAt);
    if (order.consecutiveMisses >= L039_MIN_CLEAN_MISSES && elapsed >= deps.l039MissWindowMs) {
      // L039/L093 归档前必查新鲜持仓、挂单与成交排除反证
      try {
        const [pending, positions] = await Promise.all([
          withPhaseSignal(deps.settleTimeoutMs, sig => client.readPendingOrders(account.credentials, sig, mode), [signal]),
          withPhaseSignal(deps.settleTimeoutMs, sig => client.readPositions(account.credentials, account.posMode, sig, mode), [signal]),
        ]);
        const matchedPending = [...pending.orders, ...pending.algos].find(
          p => p.clOrdId === order.clOrdId || (order.remoteOrdId !== null && p.ordId === order.remoteOrdId),
        );
        if (matchedPending) {
          order.consecutiveMisses = 0;
          order.lastError = `L039 归档被阻：远端挂单列表仍存在原单（${matchedPending.ordId}）`;
          order.updatedAt = deps.now();
          persistPostSend(deps, account, order, job, undefined, 'L039 挂单反证写盘');
          return { status: 'still_working', message: order.lastError };
        }
        if (order.remoteOrdId) {
          const fills = await withPhaseSignal(
            deps.settleTimeoutMs,
            sig => client.readOrderFills(account.credentials, { symbol: order.symbol, ordId: order.remoteOrdId! }, sig, mode),
            [signal],
          );
          if (fills.length > 0) {
            order.consecutiveMisses = 0;
            order.lastError = `L039 归档被阻：查无原单但查到 ${fills.length} 笔成交明细反证`;
            order.updatedAt = deps.now();
            persistPostSend(deps, account, order, job, undefined, 'L039 成交反证写盘');
            return { status: 'error', message: order.lastError };
          }
        }
        const posRec = ensureAccountPosition(deps.store, account, deps.now());
        const expectedSide: 'long' | 'short' = order.reduceOnly
          ? (order.side === 'buy' ? 'short' : 'long')
          : (order.side === 'buy' ? 'long' : 'short');
        const sameSideRemote = positions
          .filter(p => p.symbol === order.symbol && p.side === expectedSide)
          .reduce((acc, p) => add(acc, p.qty), '0');
        const ownedQty = posRec.ownedQtyBySymbol[order.symbol] ?? '0';
        const extQty = knownExternalQty || '0';
        if (!order.reduceOnly) {
          const expectedMax = add(ownedQty, extQty);
          if (cmp(sameSideRemote, expectedMax) > 0) {
            order.consecutiveMisses = 0;
            order.lastError = `L039 归档被阻：远端 ${order.symbol} 同侧实仓（${sameSideRemote}）超出账本与已知外部仓之和（${expectedMax}）`;
            order.updatedAt = deps.now();
            persistPostSend(deps, account, order, job, undefined, 'L039 持仓反证写盘');
            return { status: 'error', message: order.lastError };
          }
        } else {
          const expectedMin = add(ownedQty, extQty);
          if (cmp(sameSideRemote, expectedMin) < 0) {
            order.consecutiveMisses = 0;
            order.lastError = `L039 归档被阻：只减单查无原单但远端 ${order.symbol} 同侧实仓（${sameSideRemote}）低于账本与已知外部仓之和（${expectedMin}）`;
            order.updatedAt = deps.now();
            persistPostSend(deps, account, order, job, undefined, 'L039 只减持仓反证写盘');
            return { status: 'error', message: order.lastError };
          }
        }
      } catch (err) {
        order.consecutiveMisses = 0;
        order.lastError = `L039 归档前反证核查失败（已清零查无计数）：${sanitizeErrorText(err)}`;
        order.updatedAt = deps.now();
        persistPostSend(deps, account, order, job, undefined, 'L039 反证读取失败写盘');
        return { status: 'error', message: order.lastError };
      }

      order.status = 'not_found_cleared';
      order.lastError = `已连续 ${order.consecutiveMisses} 次干净查无、过 ${Math.round(elapsed / 1000)}s 观察窗且核无持仓/挂单/成交反证，归档为未建单（L039）`;
      order.updatedAt = deps.now();
      persistPostSend(deps, account, order, job, undefined, 'L039 归档写盘');
      return { status: 'cleared', message: order.lastError };
    }
    order.lastError = `干净查无 ${order.consecutiveMisses}/${L039_MIN_CLEAN_MISSES} 次，已过 ${Math.round(elapsed / 1000)}s/${Math.round(deps.l039MissWindowMs / 1000)}s 观察窗`;
    order.updatedAt = deps.now();
    persistPostSend(deps, account, order, job, undefined, 'L039 查无计数写盘');
    return { status: 'still_working', message: order.lastError };
  }

  order.consecutiveMisses = 0;
  if (cmp(detail.filledQty, order.bookedFilledQty) < 0 || cmp(detail.filledQty, order.filledQty) < 0) {
    order.status = 'uncertain';
    order.lastError = `核单回报成交量（${detail.filledQty}）低于已记录值（${order.filledQty}），拒绝回退并保留待核`;
    order.updatedAt = deps.now();
    persistPostSend(deps, account, order, job, undefined, '核单成交量回退拦截写盘');
    return { status: 'error', message: order.lastError };
  }

  order.remoteOrdId = detail.ordId || order.remoteOrdId;
  if (!detail.terminal) {
    order.filledQty = detail.filledQty;
    order.avgPx = detail.avgPx;
    order.fee = detail.fee;
    order.status = detail.status;
    order.lastError = `远端原单仍在途（${detail.status}，已成交 ${detail.filledQty}）`;
    order.updatedAt = deps.now();
    persistPostSend(deps, account, order, job, undefined, '核单在途写盘');
    return { status: 'still_working', message: order.lastError };
  }

  let nextFilledQty = detail.filledQty;
  let nextAvgPx = detail.avgPx;
  let nextFee = detail.fee;

  if (!isZero(detail.filledQty)) {
    if (!order.remoteOrdId) {
      order.status = 'uncertain';
      order.lastError = `核单详情显示已成交 ${detail.filledQty} 但缺少 remoteOrdId（L212）`;
      order.updatedAt = deps.now();
      persistPostSend(deps, account, order, job, undefined, '核单缺单号写盘');
      return { status: 'error', message: order.lastError };
    }
    try {
      const fills = await withPhaseSignal(
        deps.settleTimeoutMs,
        sig => client.readOrderFills(account.credentials, { symbol: order.symbol, ordId: order.remoteOrdId! }, sig, mode),
        [signal],
      );
      if (fills.length === 0) {
        order.status = 'uncertain';
        order.lastError = `核单成交明细为空但委托详情显示已成交 ${detail.filledQty}（L212 证据不足）`;
        order.updatedAt = deps.now();
        persistPostSend(deps, account, order, job, undefined, '核单空成交明细写盘');
        return { status: 'error', message: order.lastError };
      }
      mergeFills(order, fills);
      const sum = summarizeFills(order.fillsByTradeId);
      if (cmp(sum.totalQty, detail.filledQty) !== 0 || cmp(sum.totalQty, order.bookedFilledQty) < 0) {
        order.status = 'uncertain';
        order.lastError = `核单成交明细（${sum.totalQty}）与委托详情（${detail.filledQty}）不一致`;
        order.updatedAt = deps.now();
        persistPostSend(deps, account, order, job, undefined, '核单成交冲突写盘');
        return { status: 'error', message: order.lastError };
      }
      nextFilledQty = sum.totalQty;
      nextAvgPx = sum.avgPx ?? detail.avgPx;
      nextFee = sum.totalFee;
    } catch (err) {
      order.lastError = `核单读成交明细失败：${sanitizeErrorText(err)}`;
      order.updatedAt = deps.now();
      persistPostSend(deps, account, order, job, undefined, '核单成交明细异常写盘');
      return { status: 'error', message: order.lastError };
    }
  }

  order.filledQty = nextFilledQty;
  order.avgPx = nextAvgPx;
  order.fee = nextFee;
  order.status = detail.status;
  order.lastError = null;
  const barrier: BitgetKoruSettledBarrier = {
    clOrdId: order.clOrdId,
    remoteOrdId: order.remoteOrdId,
    venue: order.venue,
    uid: account.uid,
    symbol: order.symbol,
    side: order.side,
    reduceOnly: order.reduceOnly,
    orderType: order.orderType,
    tif: order.orderType,
    qty: order.qty,
    price: order.price,
    settledAt: deps.now(),
  };
  commitOrderFillProgress(deps, job, order, account, barrier);
  const l234 = await verifyL234ZeroPendingBarrier(deps, account, order.symbol, barrier, signal);
  if (!l234.ok) {
    return { status: 'error', message: `原单终态已入账但 L234 屏障未通过：${l234.reason}` };
  }
  return { status: 'settled', message: `原单核清终态：${detail.status}，成交 ${order.filledQty}` };
}

/** 识别同主账户（mainUid）分组，供 SMP 串行保护与脱敏展示。 */
export function computeSharedMainUidGroups(
  accounts: readonly { accountId: string; uid: string; mainUid: string | null }[],
): Map<string, string> {
  const byMaster = new Map<string, string[]>();
  for (const a of accounts) {
    const master = a.mainUid && a.mainUid.trim() ? a.mainUid.trim() : a.uid.trim();
    if (!master) continue;
    const arr = byMaster.get(master) ?? [];
    arr.push(a.accountId);
    byMaster.set(master, arr);
  }
  const map = new Map<string, string>();
  for (const [master, ids] of byMaster) {
    if (ids.length < 2) continue;
    const label = `同主号 ${maskUid('okx', master) ?? '***'}`;
    for (const id of ids) map.set(id, label);
  }
  return map;
}

export interface OkxPoolCandidate {
  record: BitgetKoruPoolAccountRecord;
  position: BitgetKoruAccountPositionRecord;
  externalKoruShares: string;
  maxKoruShares: number;
  blocked: boolean;
}

/**
 * OKX 多号池单令牌轮转选择（水位最低优先）：
 * 排除禁用、attention、故障隔离或已触达 KORU 甜点档硬帽的账户，
 * 按 (ownedKoru + externalKoru) / maxKoruShares 升序 -> lastTokenAt 升序 -> accountId 升序选出唯一持令牌账户。
 */
export function selectNextOkxPoolCandidate(candidates: readonly OkxPoolCandidate[]): OkxPoolCandidate | null {
  const eligible = candidates.filter(c => {
    if (!c.record.enabled || c.blocked || c.position.status === 'attention') return false;
    const totalKoru = Number(add(c.position.ownedQtyBySymbol[KORU_SYMBOL] ?? '0', c.externalKoruShares));
    return Number.isFinite(totalKoru) && totalKoru < c.maxKoruShares;
  });
  if (eligible.length === 0) return null;
  eligible.sort((a, b) => {
    const totalA = Number(add(a.position.ownedQtyBySymbol[KORU_SYMBOL] ?? '0', a.externalKoruShares));
    const totalB = Number(add(b.position.ownedQtyBySymbol[KORU_SYMBOL] ?? '0', b.externalKoruShares));
    const ratioA = a.maxKoruShares > 0 ? totalA / a.maxKoruShares : 1;
    const ratioB = b.maxKoruShares > 0 ? totalB / b.maxKoruShares : 1;
    if (ratioA !== ratioB) return ratioA - ratioB;
    const tA = a.position.lastTokenAt ?? 0;
    const tB = b.position.lastTokenAt ?? 0;
    if (tA !== tB) return tA - tB;
    return a.record.accountId.localeCompare(b.record.accountId);
  });
  return eligible[0]!;
}

/** SMP 防自成交保护：调仓 / 修复计划严格排为「先串行全部 reduceOnly 减仓，再串行加仓」。 */
export function orderReduceBeforeAdd<T extends { reduceOnly: boolean }>(items: readonly T[]): T[] {
  const reduces = items.filter(i => i.reduceOnly);
  const adds = items.filter(i => !i.reduceOnly);
  return [...reduces, ...adds];
}
