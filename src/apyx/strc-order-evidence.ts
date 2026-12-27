import {
  meetsCancelEvidence, mergeCancelEvidence, OrderOwnerConflict, VenueError,
  type CancelEvidence, type OrderReport, type OrderRequest, type VenueConnector,
} from '../connector.ts';
import type { AccountBinding } from '../contracts.ts';
import { cmp } from '../decimal.ts';
import { hedgeAccountKey, type ApyxHedgeRecord } from './exec-types.ts';

// CoW 和循环贷各自持有原单与元数据。共享队列只负责串行，跨重启的依据留在原执行库。
interface Ledger {
  tx<T>(operation: () => T): T;
  getHedge(client: string): ApyxHedgeRecord | null;
  updateHedge(record: ApyxHedgeRecord): void;
  getMeta(key: string): string | null;
  setMeta(key: string, value: string | null): void;
}

interface Evidence {
  account: string;
  positionId: string;
  remoteId: string | null;
  floor?: CancelEvidence;
  blocked?: string;
}

const FROZEN = 'STRC 原单冻结';
export class StrcOrderFrozen extends Error {
  readonly recorded: boolean;
  constructor(message: string, recorded = false) {
    super(message);
    this.recorded = recorded;
  }
}
export const strcEvidenceKey = (client: string) => 'strc_evidence:' + client;

// 仅在原单和元数据两处都无法写入时兜底，防止本进程把普通查询当作解冻。
const failedWrites = new WeakMap<Ledger, Map<string, string>>();

function readEvidence(store: Ledger, order: ApyxHedgeRecord): Evidence {
  const failure = failedWrites.get(store)?.get(order.clientOrderId);
  if (failure || order.error?.startsWith(FROZEN)) throw new StrcOrderFrozen(failure ?? order.error!, true);
  const account = order.binanceAccountKey;
  if (!account || order.mode !== 'live' || (order.status !== 'inflight' && order.status !== 'unknown')) {
    throw new StrcOrderFrozen('STRC 未找到原账户上的未决委托，须人工核对');
  }
  try {
    const raw = store.getMeta(strcEvidenceKey(order.clientOrderId));
    if (raw === null) return { account, positionId: order.positionId, remoteId: order.remoteId };
    const data = JSON.parse(raw) as Evidence;
    if (data.blocked) throw new StrcOrderFrozen(data.blocked, true);
    if (data.account !== account || data.positionId !== order.positionId || !order.remoteId || data.remoteId !== order.remoteId
      || !data.floor || !Number.isSafeInteger(data.floor.updatedAt) || data.floor.updatedAt < 0
      || typeof data.floor.filledQuantity !== 'string' || cmp(data.floor.filledQuantity, '0') < 0
      || cmp(data.floor.filledQuantity, order.qty) > 0) throw new Error('invalid evidence');
    return data;
  } catch (error) {
    if (error instanceof StrcOrderFrozen) throw error;
    throw new StrcOrderFrozen(`${FROZEN}，${order.clientOrderId} 的证据无法核对，需人工核对原单`);
  }
}

/** 对冻结中的原单禁用自动查询、撤单和未创建推断。 */
export function strcFrozenReason(store: Ledger, order: ApyxHedgeRecord): string | null {
  try { readEvidence(store, order); return null; }
  catch (error) { if (error instanceof StrcOrderFrozen) return error.message; throw error; }
}

/** 在持仓事务内复核，不允许旧内存副本在回调写入较强证据后入账或删除冻结。 */
export function checkStrcBooking(
  store: Ledger, order: ApyxHedgeRecord | null, next: ApyxHedgeRecord, report?: OrderReport,
): boolean {
  if (!order || order.mode !== 'live' || (order.status !== 'unknown' && order.status !== 'inflight')) return false;
  if (order.remoteId && next.remoteId && next.remoteId !== order.remoteId) throw new Error('STRC 回报与原交易所编号冲突，须人工核对');
  if (!order.binanceAccountKey) return false;
  const data = readEvidence(store, order);
  if (!data.floor) return false;
  const terminal = next.status !== 'unknown' && next.status !== 'inflight';
  if (!terminal && cmp(next.filledQty, order.filledQty) === 0) return false;
  if (!report || report.clientOrderId !== order.clientOrderId || report.remoteId !== data.remoteId || next.remoteId !== data.remoteId
    || report.terminal !== terminal || cmp(next.filledQty, report.filledQuantity) !== 0 || !meetsCancelEvidence(data.floor, report)) {
    throw new Error('STRC 缺少满足原单时标与累计成交证据下限的回报，继续待核');
  }
  return terminal;
}

function freeze(store: Ledger, original: ApyxHedgeRecord, data: Evidence, detail: string): never {
  const client = original.clientOrderId;
  const floor = data.floor ? `，已见累计下限 ${data.floor.filledQuantity}，时标 ${data.floor.updatedAt}` : '';
  const blocked = `${FROZEN}，${client} ${detail}${floor}，禁止自动查撤和重发，须人工核对原单归属`;
  let durable = false;
  // 两次独立写入。即使首次写证据失败，仍尝试保存完整下限，并在原记录保留冻结原因。
  try {
    store.setMeta(strcEvidenceKey(client), JSON.stringify({ ...data, blocked }));
    durable = true;
  } catch { /* 继续单独写原行 */ }
  try {
    const current = store.getHedge(client);
    if (current && current.positionId === original.positionId && current.binanceAccountKey === data.account
      && (current.status === 'inflight' || current.status === 'unknown')) {
      store.updateHedge({ ...current, remoteId: current.remoteId ?? data.remoteId, status: 'unknown', error: blocked });
      durable = true;
    }
  } catch { /* 元数据已先行尝试，下面统一停机 */ }
  if (!durable) {
    const pending = failedWrites.get(store) ?? new Map<string, string>();
    pending.set(client, blocked);
    failedWrites.set(store, pending);
  }
  throw new StrcOrderFrozen(blocked, true);
}

/** 同步保留首号与独立时标、累计量下限。旧正量只用于阻止误结清，不能传给成交入账。 */
function observe(store: Ledger, order: ApyxHedgeRecord, report: OrderReport, retained: Evidence): boolean {
  // 先用发单意图或查撤前取出的原单校验回报。即使下一个 SQLite 读取失败，也能独立冻结首号和下限。
  let next = retained;
  try {
    if (!report.remoteId || report.clientOrderId !== order.clientOrderId || (retained.remoteId && retained.remoteId !== report.remoteId)
      || report.symbol !== order.symbol || report.side !== order.side || cmp(report.quantity, order.qty) !== 0) {
      throw new OrderOwnerConflict('read-failed', '回报与原委托冲突');
    }
    const floor = mergeCancelEvidence(retained.floor, report);
    next = { ...retained, remoteId: report.remoteId, floor };
    const eligible = store.tx(() => {
      const current = store.getHedge(order.clientOrderId);
      if (!current || current.positionId !== retained.positionId || current.binanceAccountKey !== retained.account) {
        throw new OrderOwnerConflict('read-failed', '原单账户或持仓变化');
      }
      if (current.remoteId && current.remoteId !== report.remoteId) {
        // 兄弟引擎可能在网络等待期间已保存首号。不得把本次异号回报的量记到该编号下。
        next = { ...retained, remoteId: current.remoteId };
        next = readEvidence(store, current);
        throw new OrderOwnerConflict('read-failed', '原交易所编号冲突');
      }
      const previous = readEvidence(store, current).floor;
      const verified = report.status !== 'acknowledged' && meetsCancelEvidence(retained.floor, report)
        && meetsCancelEvidence(previous, report) && cmp(report.filledQuantity, current.filledQty) >= 0;
      // 合并网络等候期间留下的更强证据，独立比较交易所时标与累计量。
      if (previous) {
        floor.updatedAt = Math.max(floor.updatedAt, previous.updatedAt);
        if (cmp(previous.filledQuantity, floor.filledQuantity) > 0) floor.filledQuantity = previous.filledQuantity;
        if (previous.nonIoc) floor.nonIoc = true;
      }
      if (!current.remoteId) store.updateHedge({ ...current, remoteId: report.remoteId });
      if (!previous || floor.updatedAt !== previous.updatedAt || floor.filledQuantity !== previous.filledQuantity
        || floor.nonIoc !== previous.nonIoc) {
        store.setMeta(strcEvidenceKey(order.clientOrderId), JSON.stringify(next));
      }
      return verified;
    });
    // DELETE 与后续 GET 之间保留最新证据，同号异主时不依赖第二次读取元数据才能冻结。
    Object.assign(retained, next);
    return eligible;
  } catch (error) {
    if (error instanceof StrcOrderFrozen && error.recorded) throw error;
    // 必须已退出证据事务，否则随该事务回滚会一并丢失冻结。
    freeze(store, order, next, error instanceof OrderOwnerConflict ? '交易所编号或委托归属冲突' : '受理或成交证据读写失败');
  }
}

function original(store: Ledger, binding: AccountBinding, request: OrderRequest): ApyxHedgeRecord {
  const order = store.getHedge(request.clientOrderId);
  if (!order || !order.binanceAccountKey || order.binanceAccountKey !== hedgeAccountKey(binding)) {
    throw new StrcOrderFrozen('STRC 原委托或绑定账户不一致，须人工核对');
  }
  return order;
}

/** 所有首次实盘回报都先保留证据，即使终态成交与持仓写入随后回滚。 */
export function rememberStrcPlaceReport(store: Ledger, intent: ApyxHedgeRecord, report: OrderReport) {
  if (!intent.binanceAccountKey) throw new StrcOrderFrozen('STRC 发单意图缺少原账户，须人工核对');
  observe(store, intent, report, { account: intent.binanceAccountKey, positionId: intent.positionId, remoteId: intent.remoteId });
}

async function lookup(
  store: Ledger, binance: VenueConnector, binding: AccountBinding, request: OrderRequest, signal: AbortSignal,
  cancel: boolean, knownId?: string | null,
): Promise<OrderReport | null> {
  const current = () => original(store, binding, request);
  const order = current();
  const data = readEvidence(store, order);
  if (data.remoteId && knownId && data.remoteId !== knownId) freeze(store, order, data, '原交易所编号与后续回报冲突');
  data.remoteId ??= knownId ?? null;
  const options = { signal, remoteId: data.remoteId, expectedAssetClass: 'equity' as const };
  try {
    const report = cancel
      ? await binance.cancel(binding, request, {
        ...options,
        beforeSend: () => { readEvidence(store, current()); },
        onCancelEvidence: evidence => { observe(store, order, evidence, data); },
      })
      : await binance.query(binding, request, options);
    if (report && !observe(store, order, report, data)) {
      throw new VenueError('read-failed', 'STRC 原单时标或累计成交尚未达到已见证据下限，保留待核');
    }
    return report;
  } catch (error) {
    if (error instanceof OrderOwnerConflict) {
      freeze(store, order, data, '原交易所编号返回另一客户订单号');
    }
    throw error;
  }
}

export function queryStrcOrder(
  store: Ledger, binance: VenueConnector, binding: AccountBinding, request: OrderRequest, signal: AbortSignal,
) {
  return lookup(store, binance, binding, request, signal, false);
}

/** 停止和故障清理都须使用独立信号。普通查询失败由调用方继续核对，冻结必须立即停止。 */
export async function cancelStrcOrder(
  store: Ledger, binance: VenueConnector, binding: AccountBinding, request: OrderRequest, knownId: string | null, timeoutMs = 3_000,
): Promise<{ report: OrderReport | null; blocked: string | null }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException('GTX 撤单超时', 'TimeoutError')), timeoutMs);
  timer.unref?.();
  try {
    const report = await lookup(store, binance, binding, request, controller.signal, true, knownId);
    return { report, blocked: null };
  } catch (error) {
    return { report: null, blocked: error instanceof StrcOrderFrozen ? error.message : null };
  } finally { clearTimeout(timer); }
}
