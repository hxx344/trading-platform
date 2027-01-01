// 统一订单执行与核清器（R3 核心资金链路，零循环依赖）。
// 完整实现：
// - 下单层二次强方向守卫（严禁 Bitget 开空 KORU / 对手所开多 KORU）；
// - 发单前原子落盘意图，发单后 SQLite 写盘失败立即触发 ledgerBlocked 全模块锁停；
// - bookedFilledQty / bookedFee 同事务增量入账，防止重复记账；
// - Post-Only 有界追价 + 撤余 + L234 零挂单屏障（<=5 次 / l234WindowMs，全字段核验）；
// - L093 查单报错重置连续查无计数；L039 3 次干净查无且满 l039MissWindowMs 才结清；
// - OKX 多号池单令牌轮转（水位最低优先）与同主号 SMP「先减后加」排程。
import { OrderOwnerConflict } from '../../connector.ts';
import { anySignal } from '../../any-signal.mjs';
import { add, cmp, fromUnits, isZero, mul, sub, units } from '../../decimal.ts';
import { sanitizeErrorText } from '../types.ts';
import { maskUid, type ResolvedAccountCredentials } from './accounts.ts';
import { readPositionSnapshot, type PendingOrderEvidence, type RemoteOrderDetailInfo, type RemotePendingOrderInfo, type UtaOrderIdentity, type VenuePrivateClient } from './clients.ts';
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
  isBitgetKoruClOrdId,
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
  const { uid, binding: _binding, ...rest } = order;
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
    if (fill.ordId !== order.remoteOrdId || fill.symbol !== order.symbol || fill.side !== order.side) {
      throw new Error(`成交归属或方向冲突：tradeId=${fill.tradeId}`);
    }
    if (cmp(fill.qty, '0') <= 0 || cmp(fill.qty, order.qty) > 0 || cmp(fill.price, '0') <= 0
      || (order.orderType !== 'market' && (order.side === 'buy' ? cmp(fill.price, order.price) > 0 : cmp(fill.price, order.price) < 0))) {
      throw new Error(`成交数量或价格超出原单限制：tradeId=${fill.tradeId}`);
    }
    if (!isZero(fill.fee) && fill.feeCcy !== 'USDT') throw new Error('成交含非 USDT 手续费，须人工折算');
    const prev = order.fillsByTradeId[fill.tradeId];
    if (prev) {
      if (prev.ordId !== fill.ordId || prev.side !== fill.side || prev.symbol !== fill.symbol
        || cmp(prev.qty, fill.qty) !== 0 || cmp(prev.price, fill.price) !== 0
        || cmp(prev.fee, fill.fee) !== 0 || prev.feeCcy !== fill.feeCcy) {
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
    if (barrier.orderType === 'market' ? cmp(pending.price || '0', '0') < 0 : cmp(pending.price, barrier.price) !== 0) return false;
    if (cmp(pending.filledQty, '0') < 0 || cmp(pending.filledQty, barrier.filledQty ?? '0') > 0) return false;
  } catch {
    return false;
  }
  return true;
}

// 同一 Maker 的回调串行执行。只有逐笔、原号和账本一致时才允许据此发出增量对冲。
type MakerUpdate = (order: BitgetKoruOrderRecord, terminal: boolean, budget: AbortSignal) => Promise<'keep' | 'cancel'>;

/** 仅对读取期间仍有可能在挂的本任务意图放行，终态历史和其它任务不能借此豁免。 */
export function matchesTaskOrder(p: RemotePendingOrderInfo, o: BitgetKoruOrderRecord, mode: string): boolean {
  if (!o.remoteOrdId || !o.uid || !p.ordId || !p.clOrdId) return false;
  const side = (o.side === 'buy') !== o.reduceOnly ? 'long' : 'short';
  if (mode === 'hedge' ? p.positionSide !== side : p.positionSide && p.positionSide !== 'net') return false;
  if (o.venue === 'okx' && !p.positionSide) return false;
  if (p.orderType !== (o.venue === 'okx' || o.orderType === 'market' ? o.orderType : 'limit')) return false;
  // OKX 双向以 side 和 posSide 区分开平，平仓请求不发送 reduceOnly。
  const closingBySide = o.venue === 'okx' && mode === 'hedge' && o.reduceOnly;
  return matchesSettledBarrier(p, {
    venue: o.venue, uid: o.uid, symbol: o.symbol, clOrdId: o.clOrdId, remoteOrdId: o.remoteOrdId,
    side: o.side, reduceOnly: closingBySide ? p.reduceOnly : o.reduceOnly, orderType: o.orderType, tif: o.orderType, qty: o.qty, price: o.price,
    filledQty: o.qty, settledAt: 0,
  }, 0, 0);
}

export function matchesBinding(order: BitgetKoruOrderRecord, account: ResolvedAccountCredentials) {
  const b = order.binding;
  if (account.source === 'dedicated' && (!b || !Number.isSafeInteger(b.version) || b.version! < 1)) return false;
  return !b || (b.source === account.source && b.mode === account.accountMode && b.posMode === account.posMode
    && b.uta === !!account.credentials.bitgetUtaUid && b.version === account.credentialVersion);
}

function authorizedMaker(job: BitgetKoruJob, order: BitgetKoruOrderRecord) {
  const id = order.clOrdId;
  return job.parallel?.makerVenue === order.venue && order.orderType === 'post_only' && isBitgetKoruClOrdId(id)
    && job.id === order.jobId && job.id === 'bgj-' + id.slice(3, 15) && id.slice(15, 17) === order.role
    && order.lastPossibleSendAt != null;
}

export function freezeOwner(deps: OrderRunnerDeps, account: ResolvedAccountCredentials, job: BitgetKoruJob, order: BitgetKoruOrderRecord) {
  const error = new Error(`${order.venue}:${order.symbol} 原单归属冲突，禁止自动撤余，须人工核对`);
  order.ownerConflict = true;
  order.status = 'uncertain';
  order.consecutiveMisses = 0;
  order.lastError = error.message;
  order.updatedAt = deps.now();
  deps.onHedgeFailure?.(error);
  persistPostSend(deps, account, order, job, undefined, '原单归属冲突写盘');
}

// V3 必须在解析保证金模式等其它字段之前核对原号。不同合约的无关委托不触碰本任务。
export function observeUtaIdentity(
  deps: OrderRunnerDeps, account: ResolvedAccountCredentials, job: BitgetKoruJob, p: UtaOrderIdentity,
  current?: BitgetKoruOrderRecord, reviewBySymbol = false,
): void {
  if (!account.credentials.bitgetUtaUid) return;
  for (const record of job.orders) {
    const o = current?.clOrdId === record.clOrdId ? current : record;
    if (o.jobId !== job.id || o.venue !== account.venue || o.uid !== account.uid || o.accountId !== account.accountId) continue;
    const sameId = !!o.remoteOrdId && p.ordId === o.remoteOrdId;
    const sameClient = p.clOrdId === o.clOrdId;
    if (!sameId && !sameClient) continue;
    if (reviewBySymbol && !sameClient && ((p.symbol && p.symbol !== o.symbol) || (p.category && p.category !== 'USDT-FUTURES'))) continue;
    if ((sameId && !!p.clOrdId && !sameClient) || (sameClient && o.remoteOrdId && !!p.ordId && !sameId)
      || (p.symbol && p.symbol !== o.symbol) || (p.category && p.category !== 'USDT-FUTURES')) {
      if (!o.ownerConflict) freezeOwner(deps, account, job, o);
    }
  }
}

// 跨组合并读、逐笔核对与 L234 可能交错。列表只提供已成交下界，绝不能触发入账。
export function observeTaskPending(
  deps: OrderRunnerDeps,
  account: ResolvedAccountCredentials,
  job: BitgetKoruJob,
  rows: RemotePendingOrderInfo[],
  current?: BitgetKoruOrderRecord,
): string | null {
  let conflict: string | null = null;
  for (const p of rows) {
    const o = current?.clOrdId === p.clOrdId ? current : job.orders.find(v => v.clOrdId === p.clOrdId);
    if (!o || o.jobId !== job.id || o.venue !== account.venue || o.uid !== account.uid || o.accountId !== account.accountId) continue;
    if (o.ownerConflict || !matchesBinding(o, account)) continue;
    const live = ['intent', 'working', 'partially_filled', 'uncertain'].includes(o.status);
    const rejected = o.status === 'rejected' && authorizedMaker(job, o);
    const early = !o.remoteOrdId && (live || rejected);
    if (!matchesTaskOrder(p, early ? { ...o, remoteOrdId: p.ordId } : o, account.posMode)) {
      // 仅客户号命中并不足以授权认领或撤余。已知的冲突须随原单保存。
      if (account.credentials.bitgetUtaUid && !p.isAlgo) freezeOwner(deps, account, job, o);
      continue;
    }
    if (!early && cmp(p.filledQty, o.filledQty) <= 0) continue;
    o.remoteOrdId ??= p.ordId;
    o.acceptedAt ??= deps.now();
    o.updatedAt = deps.now();
    if (cmp(p.filledQty, o.filledQty) > 0) o.filledQty = p.filledQty;
    if (rejected) {
      conflict = o.receiptConflict = '拒单回执与后到的同号活单冲突，按原号查撤并保留待核';
      o.status = 'uncertain';
      o.lastError = conflict;
      deps.onLateOrder?.(o);
    } else if (!live) {
      conflict = `${o.venue}:${o.symbol} 挂单列表累计成交 ${o.filledQty} 高于原单终态，停止续发并保留待核`;
      o.status = 'uncertain';
      o.lastError = conflict;
    }
    persistPostSend(deps, account, o, job, undefined, '挂单原号和成交下界写盘');
  }
  if (conflict) deps.onHedgeFailure?.(new Error(conflict));
  return conflict;
}

export interface OrderRunnerDeps {
  assertWriter?: () => void;
  beforeCancel?: (account: ResolvedAccountCredentials) => void;
  beforePlace?: (account: ResolvedAccountCredentials) => void;
  onLateOrder?: (order: BitgetKoruOrderRecord) => void;
  onHedgeFailure?: (error: unknown) => void;
  onBooked?: (order: BitgetKoruOrderRecord, qty: string) => void;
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
  reviewReason?: string,
): void {
  const t = deps.now();
  const pos = ensureAccountPosition(deps.store, account, t);
  pruneExpiredBarriers(pos, t, deps.l234WindowMs);
  const qtyDelta = cmp(order.filledQty, order.bookedFilledQty) > 0
    ? sub(order.filledQty, order.bookedFilledQty)
    : '0';
  const feeDelta = sub(order.fee, order.bookedFee);
  if (!isZero(qtyDelta) || !isZero(feeDelta)) {
    const quote = Object.values(order.fillsByTradeId).reduce((n, f) => n + units(f.qty) * units(f.price), 0n);
    const previous = BigInt(order.bookedQuoteUnits ?? '0');
    if (order.reduceOnly && cmp(qtyDelta, pos.ownedQtyBySymbol[order.symbol]) > 0) throw new Error('只减成交超过剩余模块归属');
    applyFillDeltaToOwnedPosition(pos, {
      symbol: order.symbol,
      side: order.side,
      reduceOnly: order.reduceOnly,
      deltaQty: qtyDelta,
      avgPx: isZero(qtyDelta) ? '0' : fromUnits((quote - previous) / units(qtyDelta)),
      feeDelta,
      nowMs: t,
    });
    // 同一事务留下待核标记，覆盖部成抛错、后腿失败、进程中断和原号恢复至零。
    if (order.reduceOnly && !isZero(qtyDelta)) pos.reductionPending = true;
    order.bookedFilledQty = order.filledQty;
    order.bookedFee = order.fee;
    order.bookedQuoteUnits = String(quote);
  }
  if (barrier) {
    pos.settledOrderBarriers[barrier.clOrdId] = barrier;
  }
  if (reviewReason) {
    pos.status = 'attention';
    pos.attentionReason = reviewReason;
  }
  order.updatedAt = t;
  job.updatedAt = t;
  persistPostSend(deps, account, order, job, pos, '成交流水增量入账');
  if (!isZero(qtyDelta)) deps.onBooked?.(order, qtyDelta);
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
  context?: { job: BitgetKoruJob; order: BitgetKoruOrderRecord },
): Promise<{ ok: boolean; reason: string | null }> {
  const client = deps.getClient(account.venue);
  const mode: BinanceAccountMode | undefined = account.venue === 'binance'
    ? (account.accountMode === 'portfolio-margin' ? 'portfolio-margin' : 'standard')
    : undefined;
  for (let attempt = 0; attempt < L234_MAX_CHECKS; attempt++) {
    let pending: { orders: RemotePendingOrderInfo[]; algos: RemotePendingOrderInfo[] };
    try {
      pending = await withPhaseSignal(
        deps.settleTimeoutMs,
        sig => client.readPendingOrders(account.credentials, sig, mode, context
          ? row => observeUtaIdentity(deps, account, context.job, row, context.order) : undefined),
        [signal],
      );
    } catch (err) {
      return { ok: false, reason: `L234 挂单屏障读取失败：${sanitizeErrorText(err)}` };
    }
    if (context) {
      const conflict = observeTaskPending(deps, account, context.job, pending.orders, context.order);
      if (conflict) return { ok: false, reason: 'L234 ' + conflict };
    }
    const targetAlgos = pending.algos.filter(a => a.symbol === symbol);
    if (targetAlgos.length > 0) {
      return { ok: false, reason: `L234 检测到陌生条件单滞留（${symbol} 共 ${targetAlgos.length} 笔）` };
    }
    const targetOrders = pending.orders.filter(o => o.symbol === symbol);
    if (targetOrders.length === 0) {
      try {
        deps.store.clearSettledBarrier(account.venue, account.uid, justSettled?.clOrdId ?? null, deps.now(), deps.l234WindowMs);
      } catch (err) {
        deps.onLedgerBlocked(`${account.venue}:${account.uid}`, 'L234 屏障清理写盘失败');
        throw err;
      }
      return { ok: true, reason: null };
    }

    const t = deps.now();
    const pos = ensureAccountPosition(deps.store, account, t);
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
    orderType: BitgetKoruOrderRecord['orderType'];
    makerClOrdId?: string;
    onMakerUpdate?: MakerUpdate;
    hedgeSignal?: AbortSignal;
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
    ...(params.makerClOrdId ? { makerClOrdId: params.makerClOrdId } : {}),
    venue: params.account.venue,
    accountId: params.account.accountId,
    uid: params.account.uid,
    binding: {
      source: params.account.source, mode: params.account.accountMode, posMode: params.account.posMode,
      uta: !!params.account.credentials.bitgetUtaUid, version: params.account.credentialVersion,
    },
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
  order.lastPossibleSendAt = deps.now();
  deps.store.persistOrderIntent(params.job, order);

  // 2) 记录最近可能发送时间并下单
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
      {
        signal: sig, mode,
        // 发出后独立等待受理回执，急停只禁止后续发单并打断挂单等待。
        beforeSend: () => {
          params.signal.throwIfAborted();
          params.beforeSendGuard?.();
          deps.beforePlace?.(params.account);
        },
      },
    ),
  ).catch((err): { kind: 'uncertain'; message: string } => {
    if (err instanceof OrderOwnerConflict) freezeOwner(deps, params.account, params.job, order);
    return { kind: 'uncertain', message: sanitizeErrorText(err) };
  });
  if (order.ownerConflict) {
    return { status: 'uncertain', order, filledQty: order.filledQty, avgPx: null, postOnlyRejected: false, message: order.lastError };
  }

  // 另一组核仓可能先从挂单列表核实本单，迟到的 ACK 不得冲掉已见原号和成交下界。
  if (order.remoteOrdId && (outcome.kind === 'rejected' || outcome.kind === 'not-sent'
    || (outcome.kind === 'accepted' && outcome.ordId && outcome.ordId !== order.remoteOrdId))) {
    order.status = 'uncertain';
    order.receiptConflict = order.lastError = '发单回执与已核实的挂单原号冲突，保留待核';
    persistPostSend(deps, params.account, order, params.job);
    deps.onHedgeFailure?.(new Error(order.lastError));
    // 永远沿用已核对的原号。撤余和核对末笔不授予追价或新对冲权限。
    await settleOriginal(deps, params.job, order, params.account, null);
    return { status: 'uncertain', order, filledQty: order.filledQty, avgPx: null, postOnlyRejected: false, message: order.lastError };
  }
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
    if (!params.signal.aborted && !params.job.parallel) {
      return { status: 'uncertain', order, filledQty: '0', avgPx: null, postOnlyRejected: false, message: outcome.message };
    }
    // 急停时响应也可能丢失，继续按原客户端编号查单。查无仍须保留待核。
  } else {
    order.remoteOrdId ??= outcome.ordId || null;
    order.acceptedAt = deps.now();
    order.status = 'working';
    if (outcome.filledQty && cmp(outcome.filledQty, order.filledQty) > 0) order.filledQty = outcome.filledQty;
    order.updatedAt = deps.now();
    persistPostSend(deps, params.account, order, params.job, undefined, '受理回执写盘');

  }

  const result = await settleOriginal(deps, params.job, order, params.account, null, params.signal,
    params.orderType === 'post_only' && outcome.kind === 'accepted' ? params.waitMsBeforeCancel : 0, params.onMakerUpdate, params.hedgeSignal);
  return {
    status: result.status === 'settled' || result.status === 'attention' ? result.status : 'uncertain',
    order,
    filledQty: order.filledQty,
    avgPx: order.avgPx,
    postOnlyRejected: false,
    message: result.status === 'settled' ? null : result.message,
  };
}

type Settlement = {
  status: 'settled' | 'cleared' | 'still_working' | 'error' | 'attention';
  message: string;
};

export function validateOriginal(
  order: BitgetKoruOrderRecord,
  detail: RemoteOrderDetailInfo,
  account: ResolvedAccountCredentials,
): void {
  if (detail.venue !== order.venue || detail.symbol !== order.symbol || detail.clOrdId !== order.clOrdId
    || !detail.ordId || (order.remoteOrdId && detail.ordId !== order.remoteOrdId)) {
    throw new Error('核单交易所、合约或原号冲突');
  }
  const tif = detail.tif === 'gtx' ? 'post_only' : detail.tif;
  const expectedType = order.venue === 'okx' || order.orderType === 'market' ? order.orderType : 'limit';
  if (detail.side !== order.side || cmp(detail.qty, order.qty) !== 0 || tif !== order.orderType
    || detail.orderType !== expectedType || (detail.price !== undefined &&
      (order.orderType === 'market' ? cmp(detail.price || '0', '0') < 0 : cmp(detail.price, order.price) !== 0))) {
    throw new Error('核单方向、委托数量或委托类型冲突');
  }
  if (account.posMode === 'hedge') {
    const expected = (order.side === 'buy') !== order.reduceOnly ? 'long' : 'short';
    if (detail.positionSide !== expected || (detail.reduceOnly && !order.reduceOnly)) throw new Error('双向持仓开平方向冲突');
  } else if (detail.reduceOnly !== order.reduceOnly || (detail.positionSide && detail.positionSide !== 'net')) {
    throw new Error('单向持仓只减标记或持仓模式冲突');
  }
  if (cmp(detail.filledQty, order.qty) > 0 || cmp(detail.filledQty, order.filledQty) < 0
    || cmp(detail.filledQty, order.bookedFilledQty) < 0
    || cmp(detail.filledQty, summarizeFills(order.fillsByTradeId).totalQty) < 0) {
    throw new Error(`原单累计成交量 ${detail.filledQty} 越限或低于已见成交量，拒绝回退`);
  }
}

function verifyOriginalFills(order: BitgetKoruOrderRecord, report: RemoteOrderDetailInfo, fills: readonly BitgetKoruOrderFill[]) {
  if (order.ownerConflict) throw new Error('逐笔核查时原单发生归属冲突');
  const fresh = { ...order, fillsByTradeId: {} };
  mergeFills(fresh, fills);
  mergeFills(order, fills);
  const sum = summarizeFills(order.fillsByTradeId);
  if (cmp(sum.totalQty, report.filledQty) !== 0 || cmp(summarizeFills(fresh.fillsByTradeId).totalQty, report.filledQty) !== 0) {
    throw new Error(`成交明细与委托详情不一致（${sum.totalQty}/${report.filledQty}）`);
  }
  if (report.reportedFeeUsd !== undefined && cmp(sum.totalFee, report.reportedFeeUsd) !== 0) {
    throw new Error('逐笔 USDT 手续费与原单详情不一致');
  }
  order.avgPx = sum.avgPx;
  order.fee = sum.totalFee;
}

const unscaledFill = '同号挂单已报正成交，缺少原合约或有效折股规格，无法核实股数';

/** 仅供明确的人工核单。换密钥后不能沿用旧版的撤余授权、查无计数或增量对冲回调。 */
export async function reviewRotatedOrder(
  deps: OrderRunnerDeps, job: BitgetKoruJob, order: BitgetKoruOrderRecord, account: ResolvedAccountCredentials,
  signal: AbortSignal, confirmBinding: () => void,
): Promise<Settlement> {
  const b = order.binding;
  if (!b || b.source !== 'dedicated' || account.source !== b.source
    || !Number.isSafeInteger(b.version) || b.version! < 1 || !Number.isSafeInteger(account.credentialVersion)
    || account.credentialVersion! <= b.version! || b.mode !== account.accountMode || b.posMode !== account.posMode
    || b.uta !== !!account.credentials.bitgetUtaUid || order.venue !== account.venue || order.uid !== account.uid
    || order.accountId !== account.accountId || job.id !== order.jobId || !job.orders.some(o => o.clOrdId === order.clOrdId)) {
    return { status: 'error', message: '原单账户类型或凭据版本已变化，须恢复原专户、模式及有效版本后人工核单' };
  }
  if (order.ownerConflict || order.receiptConflict) return { status: 'error', message: order.conflictHandoffId
    ? `原号冲突已登记人工接管（${order.conflictHandoffId}），保留隔离`
    : (order.receiptConflict === unscaledFill ? unscaledFill : '原号归属或受理回执冲突')
      + '，请在交接区选择“登记原单冲突，保留隔离”并核对该专户' };
  const { venue, symbol, clOrdId } = order;
  const client = deps.getClient(venue);
  const mode = account.accountMode === 'cross' ? undefined : account.accountMode;
  const read = <T>(fn: (s: AbortSignal) => Promise<T>) => withPhaseSignal(deps.settleTimeoutMs, fn, [signal]);
  const verify = () => {
    signal.throwIfAborted();
    deps.assertWriter?.();
    confirmBinding();
  };
  let detail: RemoteOrderDetailInfo;
  try {
    verify();
    const actual = await read(s => client.verifyCredentials(account.credentials, s, mode));
    verify();
    if (actual.venue !== venue || actual.uid !== order.uid || actual.mainUid !== account.mainUid
      || actual.posMode !== b.posMode || actual.accountMode !== b.mode || !!actual.uta !== b.uta) {
      throw new Error('重新核实的 UID、主账户或持仓模式与原专户不一致');
    }
    const report = await read(s => client.queryOrder(account.credentials, { symbol, clOrdId, ordId: order.remoteOrdId }, s, mode));
    // 请求发出时已验证原账户。即使此时磁盘换密钥，也要先记下已读出的同号成交下界。
    deps.assertWriter?.();
    if (!report) throw new Error('原号查无，须取得原委托终态，禁止推断未创建');
    validateOriginal(order, report, account);
    detail = report;
  } catch (err) {
    if (err instanceof OrderOwnerConflict) freezeOwner(deps, account, job, order);
    return { status: 'error', message: '换密钥只读复核未通过：' + sanitizeErrorText(err) };
  }
  order.remoteOrdId = detail.ordId;
  order.filledQty = detail.filledQty;
  order.acceptedAt ??= deps.now();
  order.consecutiveMisses = 0;
  order.status = 'uncertain';
  order.updatedAt = deps.now();
  order.lastError = detail.terminal ? '换密钥后等待核实原号逐笔、挂单和归属' : '原单仍在簿，请在原专户处理余单后再次核单';
  persistPostSend(deps, account, order, job, undefined, '换密钥人工复核下界');
  try {
    verify();
    if (!detail.terminal) return { status: 'still_working', message: order.lastError };
    const fills = await read(s => client.readOrderFills(account.credentials, { symbol, ordId: detail.ordId,
      ...(b.uta ? { clOrdId } : {}) }, s, mode));
    verifyOriginalFills(order, detail, fills);
    verify();
    let stillOpen = false, incomplete = false;
    // 缺项只影响能否结清。逐行先留住累计下界和明确反证，不能因首行缺项或后页报错丢掉它们。
    const observe = (row: PendingOrderEvidence) => {
      // 交易所编号可能按合约重复。不同合约只有明确回显本机客户号才构成异主，绝不认领其数量。
      const differentMarket = row.otherMarket || (row.symbol && row.symbol !== symbol);
      if (row.clOrdId !== clOrdId && (row.ordId !== detail.ordId || differentMarket)) return;
      stillOpen = true;
      const sameOrder = (!row.ordId || row.ordId === detail.ordId) && (!row.clOrdId || row.clOrdId === clOrdId);
      const expectedSide = account.posMode === 'hedge' ? (order.side === 'buy') !== order.reduceOnly ? 'long' : 'short' : 'net';
      const expectedType = venue === 'okx' || order.orderType === 'market' ? order.orderType : 'limit';
      const tif = row.tif === 'gtx' ? 'post_only' : row.tif;
      const previousQty = order.filledQty, previousConflict = order.ownerConflict, previousReceipt = order.receiptConflict;
      if (sameOrder && !differentMarket && !row.isAlgo && row.venue === venue && row.positiveWithoutUnits) {
        order.receiptConflict ??= unscaledFill;
      }
      if (sameOrder && !differentMarket && !row.isAlgo && row.venue === venue && row.symbol === symbol
        && row.filledQty && cmp(row.filledQty, previousQty) > 0) order.filledQty = row.filledQty;
      if (!sameOrder || row.isAlgo || row.venue !== venue || differentMarket
        || (row.side && row.side !== order.side) || (row.positionSide && row.positionSide !== expectedSide)
        || (row.reduceOnly != null && row.reduceOnly !== order.reduceOnly
          && !(venue === 'okx' && account.posMode === 'hedge' && order.reduceOnly))
        || (row.orderType && row.orderType !== expectedType) || (tif && tif !== order.orderType)
        || (row.qty && cmp(row.qty, order.qty) !== 0) || (row.filledQty && cmp(row.filledQty, order.qty) > 0)
        || (row.price && order.orderType !== 'market' && cmp(row.price, order.price) !== 0)) order.ownerConflict = true;
      if (!row.identityOnly && (!row.clOrdId || !row.ordId || !row.positionSide || !row.symbol || !row.side || row.reduceOnly == null
        || !row.orderType || !row.tif || !row.qty || !row.filledQty || !row.price)) incomplete = true;
      if (order.filledQty !== previousQty || order.ownerConflict !== previousConflict || order.receiptConflict !== previousReceipt) {
        deps.assertWriter?.();
        order.lastError = order.ownerConflict ? '在簿委托与原号归属冲突' : order.receiptConflict ?? '挂单列表已见更高累计成交，需重新核实原号和逐笔';
        order.updatedAt = deps.now();
        persistPostSend(deps, account, order, job, undefined, '换密钥挂单反证');
      }
    };
    const pending = await read(async s => {
      // 取消信号可能在读乘数时到达。仍需记录已返回的原始证据，读取结束才关闭回调。
      let observing = true;
      try {
        const result = await client.readPendingOrders(account.credentials, s, mode, p => {
          if (observing) observeUtaIdentity(deps, account, job, p, order, true);
        }, row => { if (observing) observe(row); });
        s.throwIfAborted();
        return result;
      } finally { observing = false; }
    });
    for (const row of [...pending.orders, ...pending.algos]) observe(row);
    if (order.ownerConflict) throw new OrderOwnerConflict('read-failed', '在簿委托与原号归属冲突');
    if (order.receiptConflict) throw new Error(order.receiptConflict);
    verify();
    if (incomplete) throw new Error('同号挂单缺少客户号或持仓方向等字段，请待列表更新后再次核单');
    if (stillOpen) throw new Error('原号仍见挂单，请在原专户核实余单');
    validateOriginal(order, detail, account);
  } catch (err) {
    deps.assertWriter?.();
    if (err instanceof OrderOwnerConflict) order.ownerConflict = true;
    order.lastError = '换密钥只读复核待核：' + (order.ownerConflict ? '在簿委托与原号归属冲突'
      : order.receiptConflict ?? sanitizeErrorText(err));
    persistPostSend(deps, account, order, job, undefined, '换密钥人工复核反证');
    return { status: 'error', message: order.lastError };
  }
  const message = `同户换密钥只读核清原单：${detail.status}，成交 ${order.filledQty}`;
  order.status = detail.status;
  order.lastError = null;
  commitOrderFillProgress(deps, job, order, account, undefined, message + '，待双读核仓');
  return { status: 'settled', message };
}

// 正常执行和人工核单共用同一条原号结算路径。禁止在这里重发原委托。
// 一个请求超时仍保留撤余与再查预算，所有阶段受独立总期限约束，急停不会截断收尾。
async function settleOriginal(
  deps: OrderRunnerDeps,
  job: BitgetKoruJob,
  order: BitgetKoruOrderRecord,
  account: ResolvedAccountCredentials,
  manual: { knownExternalQty: string; signal: AbortSignal } | null,
  stopSignal?: AbortSignal,
  makerWaitMs = 0,
  onMakerUpdate?: MakerUpdate,
  hedgeSignal = stopSignal,
): Promise<Settlement> {
  const knownExternalQty = manual?.knownExternalQty ?? null;
  if (account.venue !== order.venue || account.accountId !== order.accountId || account.uid !== order.uid || job.id !== order.jobId) {
    return { status: 'error', message: '核单账户、UID 或任务归属不符' };
  }
  if (!matchesBinding(order, account)) return { status: 'error', message: '原单账户类型或凭据版本已变化，保留待核' };
  if (order.ownerConflict && knownExternalQty === null) return { status: 'error', message: '原单归属冲突，须人工按原号核实' };
  const manualOwnerCheck = order.ownerConflict && knownExternalQty !== null;
  const client = deps.getClient(account.venue);
  const mode = account.venue === 'binance' && account.accountMode === 'portfolio-margin' ? 'portfolio-margin' : undefined;
  const { symbol, clOrdId } = order;
  const ref = () => ({ symbol, clOrdId, ordId: order.remoteOrdId });
  const persist = (label: string): void => {
    order.updatedAt = deps.now();
    persistPostSend(deps, account, order, job, undefined, label);
  };
  const conflict = knownExternalQty === null ? order.receiptConflict : undefined;
  const unresolved = (message: string, status: 'error' | 'still_working' = 'error', reset = true): Settlement => {
    if (reset) order.consecutiveMisses = 0;
    order.status = 'uncertain';
    if (conflict) message = conflict + '；' + message;
    order.lastError = message;
    persist('原单待核写盘');
    return { status, message };
  };

  if (order.status === 'working' || order.status === 'partially_filled') order.acceptedAt ??= order.updatedAt;
  const deadline = performance.now() + makerWaitMs;
  return withPhaseSignal(makerWaitMs + 5 * deps.settleTimeoutMs + deps.l234WindowMs, async signal => {
    // 新增授权到期必须停发。查撤、末笔逐笔和屏障使用独立且不续期的收尾预算。
    let cleanup: AbortSignal | undefined;
    const beginCleanup = () => cleanup ??= anySignal([], 7 * deps.settleTimeoutMs + deps.l234WindowMs);
    const phase = <T>(fn: (sig: AbortSignal) => Promise<T>): Promise<T> =>
      withPhaseSignal(deps.settleTimeoutMs, fn, [cleanup ?? signal]).catch(err => {
        if (err instanceof OrderOwnerConflict) freezeOwner(deps, account, job, order);
        throw err;
      });
    let queryStartedAt = 0;
    const query = () => phase(sig => {
      queryStartedAt = deps.now();
      return client.queryOrder(account.credentials, ref(), sig, mode);
    });
    const cancel = async (): Promise<void> => {
      const beforeSend = () => {
        if (order.ownerConflict) throw new Error('原单归属冲突，禁止自动撤余');
        deps.assertWriter?.();
        deps.beforeCancel?.(account);
      };
      beforeSend();
      const result = await phase(sig => client.cancelOrder(account.credentials, ref(), { signal: sig, mode, beforeSend })).catch(err => {
        if (order.ownerConflict || err instanceof OrderOwnerConflict) throw err;
        return null;
      });
      // 撤单超时、查无、被拒都不证明原单终态，以原号重查为准。
      if (result?.kind !== 'accepted') return;
      if ((result.ordId && order.remoteOrdId && result.ordId !== order.remoteOrdId) || (result.clOrdId && result.clOrdId !== clOrdId)) {
        throw new Error('撤余回执与原号不一致');
      }
      if (result.ordId && result.clOrdId === clOrdId) order.remoteOrdId ??= result.ordId;
      order.acceptedAt ??= deps.now();
      if (result.filledQty !== undefined && cmp(result.filledQty, order.filledQty) > 0) order.filledQty = result.filledQty;
      persist('撤余回执与成交下界写盘');
    };
    const readFills = (ordId: string) => phase(sig => client.readOrderFills(account.credentials, { symbol, ordId, ...(account.credentials.bitgetUtaUid ? { clOrdId } : {}) }, sig, mode));

    const verifyFills = async (report: RemoteOrderDetailInfo) => {
      const fills = await readFills(report.ordId);
      verifyOriginalFills(order, report, fills);
    };
    let detail: RemoteOrderDetailInfo | null;
    let updateError: string | null = null;
    // 人工重核同样可按受理原号撤一次余量。外仓基数只用于查无时的证据核对。
    const acceptedMaker = order.orderType === 'post_only' && (order.acceptedAt != null || !!onMakerUpdate || authorizedMaker(job, order));
    const checkExpiry = () => {
      if (onMakerUpdate && signal.aborted && !updateError) {
        updateError = '挂单核查总期限已到，停止新增并按原号核查末笔';
        deps.onHedgeFailure?.(new Error(updateError));
      }
    };
    // 内层市价原单仍需自己核清，不能等它返回才停止另一组新增。
    if (onMakerUpdate) signal.addEventListener('abort', () => {
      if (signal.reason?.name === 'TimeoutError') checkExpiry();
    }, { once: true });
    let canceled = false;
    const cancelOnce = async () => {
      if (order.ownerConflict) throw new Error('原单归属冲突未核清，禁止自动撤余');
      if (canceled) return;
      canceled = true;
      beginCleanup();
      await cancel();
    };
    let firstQueryFailed = false;
    try {
      // 抢先核原号。短时查无可等索引，查询异常或持续查无必须按已受理原号撤余后复查。
      try {
        detail = await query();
      } catch (err) {
        if (err instanceof OrderOwnerConflict || (!acceptedMaker && !stopSignal?.aborted)) throw err;
        // 兜底撤余和复查可以找回成交，不能把首查失败的这一轮算作连续查无。
        firstQueryFailed = true;
        if (order.consecutiveMisses > 0) {
          order.consecutiveMisses = 0;
          persist('原号首查失败，撤余前重置查无计数');
        }
        detail = null;
        await cancelOnce();
      }
      if (!detail && !onMakerUpdate && makerWaitMs && !canceled && !stopSignal?.aborted) {
        await sleepAbortable(Math.max(0, deadline - performance.now()), stopSignal);
      }
      if (!detail && (acceptedMaker || stopSignal?.aborted)) {
        await cancelOnce();
        detail = await query();
      }
    } catch (err) {
      return unresolved(`核单查询失败（已清零查无计数）：${sanitizeErrorText(err)}`);
    }

    if (detail === null) {
      if (order.ownerConflict) return unresolved('原单归属冲突未核清，不能按查无归档');
      if (firstQueryFailed) return unresolved('原号首查失败，撤余后仍查无原单，已清零查无计数');
      if (knownExternalQty === null) return unresolved('发单后查无原单，保留待核');
      const misses = ++order.consecutiveMisses;
      // A pre-window lookup cannot become post-window evidence just because its reply was delayed.
      const elapsed = Math.min(queryStartedAt, deps.now()) - (order.lastPossibleSendAt ?? order.createdAt);
      if (misses < L039_MIN_CLEAN_MISSES || elapsed < deps.l039MissWindowMs) {
        return unresolved(`L039 查无 ${misses}/${L039_MIN_CLEAN_MISSES} 次，已观察 ${Math.round(elapsed / 1000)}s`, 'still_working', false);
      }
      // 所有历史查询结束后再现读挂单与持仓，不能用查询前的旧现场抵消已见证据。
      try {
        if (order.remoteOrdId) {
          const fills = await readFills(order.remoteOrdId);
          if (fills.length) {
            mergeFills(order, fills);
            throw new Error('查无原单但已查到成交明细');
          }
        }
        if (order.acceptedAt !== undefined || order.remoteOrdId || !isZero(order.filledQty)
          || !isZero(order.bookedFilledQty) || Object.keys(order.fillsByTradeId).length) {
          throw new Error('原单已有受理或成交证据，禁止按查无归档');
        }
        // 每笔人工核查独占本轮原单快照。持仓先报错也须等挂单分页读完，防止上一轮
        // 仍持有邻单旧副本的回调在下一笔已经入账或释放 UID 锁后再写回。
        const [pendingRead, positionRead] = await Promise.allSettled([
          phase(async sig => {
            let observing = true;
            let pending: Awaited<ReturnType<typeof client.readPendingOrders>>;
            try {
              pending = await client.readPendingOrders(account.credentials, sig, mode, row => {
                if (observing) observeUtaIdentity(deps, account, job, row, order);
              });
            } finally {
              observing = false;
            }
            const conflict = observeTaskPending(deps, account, job, pending.orders, order);
            const rows = [...pending.orders, ...pending.algos];
            const related = rows.find(p => p.clOrdId === clOrdId) ?? rows.find(p => p.symbol === symbol);
            if (!account.credentials.bitgetUtaUid && related?.clOrdId === clOrdId && related.symbol === symbol && !related.isAlgo) {
              // 经典接口即使缺少完整回显，同客户号证据也必须先落盘。列表不能直接入账。
              order.acceptedAt ??= deps.now();
              order.remoteOrdId ??= related.ordId;
              if (related.ordId === order.remoteOrdId && related.side === order.side && cmp(related.filledQty, order.filledQty) > 0) {
                order.filledQty = related.filledQty;
              }
              persist('L039 同号挂单反证写盘');
            }
            return { conflict, related };
          }),
          phase(sig => readPositionSnapshot(client, account, sig, mode)),
        ]);
        if (pendingRead.status === 'rejected') throw pendingRead.reason;
        if (order.ownerConflict) throw new Error('原单归属冲突，不能按查无归档');
        if (pendingRead.value.conflict) throw new Error(pendingRead.value.conflict);
        if (positionRead.status === 'rejected') throw positionRead.reason;
        if (pendingRead.value.related) throw new Error('远端仍有原单或同合约委托');
        const { positions, confirm } = positionRead.value;
        (cleanup ?? signal).throwIfAborted();
        confirm?.();
        const expectedSide = (order.side === 'buy') !== order.reduceOnly ? 'long' : 'short';
        const rows = positions.filter(p => p.symbol === symbol);
        if (rows.some(p => p.side !== expectedSide || p.marginMode !== 'cross')) throw new Error('持仓方向或保证金模式冲突');
        const actual = rows.reduce((acc, p) => add(acc, p.qty), '0');
        const owned = ensureAccountPosition(deps.store, account, deps.now()).ownedQtyBySymbol[symbol] ?? '0';
        if (cmp(actual, add(owned, knownExternalQty)) !== 0) throw new Error('远端实仓与账本及已知外仓不符');
        // 人工取消只阻止按查无归档，不能复用 Maker 停止信号触发撤余或截断已受理原单的收尾。
        if (manual?.signal.aborted) throw new Error('本次人工核查已取消');
      } catch (err) {
        return unresolved(`L039 归档被阻：${sanitizeErrorText(err)}`);
      }
      order.status = 'not_found_cleared';
      order.lastError = `L039 已连续 ${misses} 次查无，观察满 ${Math.round(elapsed / 1000)}s，核无反证`;
      persist('L039 归档写盘');
      return { status: 'cleared', message: order.lastError };
    }

    // 只撤一次。每次查到的累计成交先以未决状态持久化，再等待网络，避免撤余或重启抹掉下界。
    for (let attempt = 0, early = 0; ; ) {
      order.consecutiveMisses = 0;
      order.acceptedAt ??= deps.now();
      try {
        if (order.ownerConflict && !manualOwnerCheck) return unresolved('原单归属冲突，禁止自动撤余');
        validateOriginal(order, detail, account);
        delete order.ownerConflict;
      } catch (err) {
        // 冲突详情不能替换受理时的原号。
        // 同一原号已报终态但累计量倒退，只保留冲突待核，不重复撤已终止单。
        const sameTerminal = detail.terminal && detail.venue === order.venue && detail.symbol === symbol
          && detail.clOrdId === clOrdId && !!order.remoteOrdId && detail.ordId === order.remoteOrdId;
        // 撤余可以跨越进程重启。先按自己的原号保存冲突与清零后的查无计数，不采用冲突详情的量价或编号。
        const pending = unresolved(sanitizeErrorText(err));
        if (acceptedMaker && !canceled && !sameTerminal) {
          try { await cancelOnce(); } catch (cancelError) { return unresolved(sanitizeErrorText(cancelError)); }
        }
        return pending;
      }
      order.remoteOrdId = detail.ordId;
      order.filledQty = detail.filledQty;
      order.avgPx = detail.avgPx;
      order.status = detail.terminal ? 'uncertain' : detail.status;
      order.lastError = conflict ?? null;
      persist('原单成交下界写盘');
      if (detail.terminal) break;
      if (onMakerUpdate && !canceled && !updateError && !stopSignal?.aborted && !signal.aborted) {
        let keep = false;
        try {
          if (cmp(order.filledQty, order.bookedFilledQty) > 0) {
            try {
              await verifyFills(detail);
              if (order.ownerConflict) return unresolved('增量核查时原单发生归属冲突');
              validateOriginal(order, detail, account);
            } catch {
              // 逐笔可领先刚取得的原单累计量。尚未提交对冲，撤余后再核最后一笔。
              await cancelOnce();
              detail = await query();
              if (!detail) return unresolved('增量成交核验后查无原单，保留待核');
              attempt++;
              if (attempt > 4) return unresolved('增量成交与原单始终不一致，待核');
              continue;
            }
            commitOrderFillProgress(deps, job, order, account);
          }
          signal.throwIfAborted();
          keep = await onMakerUpdate(order, false, signal) === 'keep';
        } catch (err) {
          if (!updateError) {
            updateError = sanitizeErrorText(err);
            deps.onHedgeFailure?.(err);
          }
        }
        if (keep && !canceled && !stopSignal?.aborted && !signal.aborted && deadline > performance.now()) {
          await sleepAbortable(Math.min(250, deadline - performance.now()), stopSignal);
          if (!stopSignal?.aborted && performance.now() < deadline) {
            const next = await query().catch(() => null);
            if (next) { detail = next; continue; }
          }
        }
      }
      checkExpiry();
      if (attempt >= 4 || cleanup?.aborted) return unresolved('原单撤余后仍未核清终态', 'still_working');
      try {
        if (!canceled) {
          // 仅对零成交挂单增加两次有界复查。成交后立即核余，撤后查单次数独立计数。
          const pause = early === 0 ? 150 : 400;
          if (!onMakerUpdate && acceptedMaker && early < 2 && isZero(order.filledQty)
            && deadline - performance.now() > pause + 200 && !stopSignal?.aborted) {
            early++;
            await sleepAbortable(pause, stopSignal);
            if (!stopSignal?.aborted) {
              const next = await query().catch(err => {
                if (err instanceof OrderOwnerConflict) throw err;
                return null;
              });
              if (next) { detail = next; continue; }
            }
          } else if (!onMakerUpdate && isZero(order.filledQty)) {
            await sleepAbortable(Math.max(0, deadline - performance.now()), stopSignal);
          }
          await cancelOnce();
        } else await sleepAbortable(50, cleanup);
        attempt++;
        detail = await query();
      } catch (err) {
        return unresolved(`撤余后查单失败：${sanitizeErrorText(err)}`);
      }
      if (!detail) return unresolved('撤余后查无原单，保留待核');
    }

    // 即使撤后报零也查逐笔。要求本次完整读数及历史并集均与终态一致。
    beginCleanup();
    try {
      await verifyFills(detail);
      if (order.ownerConflict) return unresolved('末笔核查时原单发生归属冲突');
      // 逐笔读取期间另一组可能刚刚持久化更高下界。核对到入账之间不再 await。
      validateOriginal(order, detail, account);
    } catch (err) {
      return unresolved(`L212 成交核验失败：${sanitizeErrorText(err)}`);
    }
    checkExpiry();
    order.status = conflict ? 'uncertain' : detail.status;
    const barrier: BitgetKoruSettledBarrier = {
      clOrdId, remoteOrdId: order.remoteOrdId, venue: order.venue, uid: account.uid,
      symbol, side: order.side, reduceOnly: order.reduceOnly, orderType: order.orderType,
      tif: order.orderType, qty: order.qty, price: order.price, filledQty: detail.filledQty, settledAt: deps.now(),
    };
    commitOrderFillProgress(deps, job, order, account, barrier);
    if (onMakerUpdate && !updateError && !hedgeSignal?.aborted) {
      try { await onMakerUpdate(order, true, signal); }
      catch (err) {
        if (!updateError) {
          updateError = sanitizeErrorText(err);
          deps.onHedgeFailure?.(err);
        }
      }
    }
    checkExpiry();
    const checked = await verifyL234ZeroPendingBarrier(deps, account, symbol, barrier, cleanup ?? signal, { job, order });
    if (conflict) return { status: 'attention', message: conflict };
    if (order.status === 'uncertain') return { status: 'attention', message: order.lastError ?? '挂单与终态冲突，待核' };
    if (updateError) return { status: 'attention', message: updateError };
    if (!checked.ok) return { status: 'attention', message: checked.reason ?? 'L234 零挂单未核清' };
    return { status: 'settled', message: `原单核清终态：${detail.status}，成交 ${order.filledQty}` };
  });
}

export async function reconcileUncertainOrder(
  deps: OrderRunnerDeps,
  job: BitgetKoruJob,
  order: BitgetKoruOrderRecord,
  account: ResolvedAccountCredentials,
  signal: AbortSignal,
  knownExternalQty: string | null = '0',
): Promise<{ status: 'cleared' | 'settled' | 'still_working' | 'error'; message: string }> {
  if (signal.aborted) return { status: 'error', message: '核单已取消' };
  const result = await settleOriginal(deps, job, order, account, knownExternalQty === null ? null : { knownExternalQty, signal });
  return { status: result.status === 'attention' ? 'error' : result.status, message: result.message };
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
