import { isPairCleanlyMatched } from './batch-rules.ts';
import { verifyBatchPositions } from './batch-positions.ts';
import { rejectPause } from './entry-rejects.ts';
import { ContractError } from '../contracts.ts';
import { confirmedRuleIssue, OrderEvidence, OrderRejected } from './client.ts';
import {
  disputedFirstMessage, hasPrivateRead, hasSubmissionEvidence, hasUnboundPendingCandidate, HEDGE_DISPUTE, onlySettledTrades, watchEvidence,
} from './evidence.ts';
import type { Runtime } from './execution.ts';
import { D, requireOwned } from './guards.ts';
import { conflict, type Book } from './ledger.ts';
import { accountPosFor, ownedQtyFor, ownedSymbolMap, resolvePair } from './pair.ts';
import { readAccountAfterSettled, type SettledOrder } from './rpi.ts';
import { isMakerTif, type Account, type BalancePreview, type CrossExClient, type Intent, type Order } from './types.ts';
import { resolvePendingOrder, watchPendingOrder } from './batch-orders.ts';

export function sameSymbolPositions(
  account: Account,
  expectedMap: Readonly<Record<string, string>>,
): boolean {
  const allSyms = new Set([...Object.keys(expectedMap), ...Object.keys(account.positionsBySymbol ?? {})]);
  for (const sym of allSyms) {
    if (!new D(accountPosFor(account, sym)).eq(expectedMap[sym] ?? '0')) return false;
  }
  return true;
}

export interface PositionHint {
  live: () => boolean;
  ready?: boolean;
  wake?: () => void;
}

/** 复用 L234 刚结清挂单滞留重读 + L054 持仓滞后有界等待（异动外部仓位 0 重试立即中止）。 */
export async function readAccountAfterGenericSettled(
  runtime: Runtime,
  api: CrossExClient,
  settled: readonly SettledOrder[],
  beforeOwnedMap: Readonly<Record<string, string>>,
  delays: readonly number[] = [250, 500, 750],
  deadlineMs = 3000,
  hint?: PositionHint,
): Promise<Account> {
  const { book, now, pause } = runtime;
  const deadline = now() + deadlineMs;
  let account = await readAccountAfterSettled(runtime, api, settled);
  const expectedMap = ownedSymbolMap(book.state.owned, book.state.ownedBySymbol);
  let afterWake: { planned: number; saved: number; readAt: number } | undefined;
  const canWake = () => hint?.live() && !runtime.stopping() && !(api.readBackoff?.() ?? 0);
  for (const [i, delay] of delays.entries()) {
    const current = now();
    const binding = book.state.binding;
    if (!binding || account.uid !== binding.uid || account.openOrders.length > 0
      || current - account.at < 0 || current - account.at >= 6000
      || !sameSymbolPositions(account, beforeOwnedMap)
      || sameSymbolPositions(account, expectedMap)) {
      break;
    }
    verifyBatchPositions(runtime, account, 'lag');
    // 抢读省下的等待只补一次，原定复查时点则逐轮保留到末次。
    // 后续读取或限频造成越窗时，已发起的补读可以覆盖较早的时点。
    let due = current + delay;
    if (afterWake) {
      afterWake.planned += delay;
      due += afterWake.saved;
      afterWake.saved = 0;
      if (due > deadline) {
        if (afterWake.readAt >= afterWake.planned) continue;
        due = Math.max(current, afterWake.planned);
      }
    }
    if (due > deadline || runtime.stopping()) break;
    if (hint && !afterWake && i + 1 < delays.length && due + delays[i + 1] <= deadline && canWake()) {
      if (!hint.ready) {
        await new Promise<void>((resolve, reject) => {
          hint.wake = () => { if (canWake()) resolve(); };
          void pause(delay).then(resolve, reject);
        }).finally(() => { hint.wake = undefined; });
      }
      if (hint.ready && canWake()) {
        const at = now();
        afterWake = { planned: due, saved: Math.max(0, due - at), readAt: at };
      } else if (hint.ready && now() < due) await pause(due - now());
    } else if (due > current) await pause(due - current);
    if (hint) {
      // 并行读取可能刚触发限频，重读不能用掉窗口外的时间。
      const backoff = api.readBackoff?.() ?? 0;
      if (runtime.stopping() || now() + backoff > deadline) break;
      if (backoff > 0) await pause(backoff);
      const readAt = now();
      if (readAt > deadline || (api.readBackoff?.() ?? 0) > 0) break;
      if (afterWake) afterWake.readAt = readAt;
    }
    if (runtime.stopping()) break;
    account = await readAccountAfterSettled(runtime, api, settled);
  }
  return account;
}

// 首轮和恢复共用同一收尾检查。核仓期间出现新的读取或反证时不能清掉原批索引。
export function hedgeCloseFence(book: Book, wasGranted?: boolean) {
  const start = book.state, { job, bindingVersion } = start;
  let revision = book.revision;
  if (!job?.genericRepair?.first) return;
  const batch = job.genericRepair.batch;
  const check = () => {
    const s = book.state;
    if (book.blocked || book.revision !== revision || hasPrivateRead(book) ||
        s.bindingVersion !== bindingVersion || s.job?.id !== job.id || s.job.genericRepair?.batch !== batch ||
        (wasGranted && !s.job.autoResume?.generic)) {
      throw conflict('自动修复期间账本已变化');
    }
  };
  // 新逐笔可能提前开仓时标。只在重新检查两腿仓位身份之前接纳，之后至关账一律锁定版本。
  const beforePositions = () => {
    if (wasGranted && book.revision !== revision && onlySettledTrades(book, start, revision)) revision = book.revision;
    check();
  };
  return { jobId: job.id, check, beforePositions };
}

export async function executeAcceptedGenericBalance(
  runtime: Runtime,
  preview: BalancePreview,
  intent: Intent,
  beforeOwnedMap: Readonly<Record<string, string>>,
  guardDispatch: () => void,
  onRejected?: (message: string) => void,
): Promise<
  | { status: 'rejected'; message: string; ruleIssue?: string }
  | { status: 'pending'; message: string }
  | { status: 'done'; matched: boolean; message: string; ruleIssue?: string }
> {
  const { book, now } = runtime;
  const watch = watchEvidence(book)!;
  const api = runtime.client(guardDispatch);
  const pair = preview.pair!;
  let id: string | undefined;
  try {
    const link = runtime.link;
    const ws = link && link.job === book.state.job?.id && link.binding === book.state.bindingVersion && link.ws.alive
      && link.ws.uid === book.state.binding?.uid && !book.state.job?.plan.dividendMandate &&
      intent.tif === 'IOC' ? link.ws : undefined;
    id = await api.place(intent, watch, ws);
  } catch (error) {
    if (book.blocked || book.state.job?.pending?.text !== intent.text) {
      return { status: 'pending', message: '一键平衡委托状态待核对，已保留原号' };
    }
    if (error instanceof OrderRejected) {
      let rejected = false;
      try {
        await runtime.reads.settle(intent.text, () => {
          if (hasSubmissionEvidence(book.evidence) || hasUnboundPendingCandidate(book.evidence, book.state.pendingAt)) {
            throw conflict('委托拒绝与已见证据不符，保留原号');
          }
          onRejected?.(error.message);
          rejected = true;
        });
      } catch {
        book.update(s => {
          s.job!.status = 'review';
          s.job!.message = '一键平衡拒绝与已见证据不符，保留原号，请核对订单与持仓';
          s.job!.nextAt = null;
          s.job!.updatedAt = now();
        });
        return { status: 'pending', message: '一键平衡拒绝与已见证据不符，保留原号' };
      }
      if (rejected) return { status: 'rejected', message: error.message, ruleIssue: confirmedRuleIssue(error) };
    }
    if (error instanceof OrderEvidence) {
      if (!error.unrelated) watch.record([{}]);
      book.update(s => {
        s.job!.status = 'review';
        s.job!.message = '一键平衡受理回执无法匹配，保留原号，请核对订单与持仓';
        s.job!.nextAt = null;
        s.job!.updatedAt = now();
      });
      return { status: 'pending', message: '一键平衡受理回执无法匹配，保留原号' };
    }
  }
  if (book.blocked || book.state.job?.pending?.text !== intent.text) {
    return { status: 'pending', message: '一键平衡受理号与已见委托不符，保留原号' };
  }
  if (id && watch.orderId && watch.orderId !== id) {
    watch.record([{ conflict: true }]);
    book.update(s => {
      s.job!.status = 'review';
      s.job!.message = '一键平衡受理号与已见委托不符，保留原号，请核对订单与持仓';
      s.job!.nextAt = null;
      s.job!.updatedAt = now();
    });
    return { status: 'pending', message: '一键平衡受理号与已见委托不符，保留原号' };
  }
  if (id) watch.record([{ orderId: id }]);
  let order: Order;
  try {
    order = await resolvePendingOrder(runtime, runtime.client());
  } catch (error) {
    const reason = error instanceof ContractError ? error.message : '一键平衡结果未确认，请按原编号核对，未重发';
    book.update(s => {
      s.job!.status = 'review';
      s.job!.message = reason + '。请核对实际持仓和未决委托';
      s.job!.nextAt = null;
      s.job!.updatedAt = now();
    });
    return { status: 'pending', message: reason };
  }
  if (new D(order.filled).isZero()) {
    const msg = '一键平衡 ' + (intent.tif ?? 'FOK') + ' 未成交（' + (order.rejection ?? order.status) + '），仓位无变化，可刷新后重试或调高滑点';
    book.update(s => {
      s.inBatch = false;
      s.job!.status = 'review';
      s.job!.message = msg;
      s.job!.nextAt = null;
      s.job!.updatedAt = now();
    });
    return { status: 'done', matched: false, message: msg, ruleIssue: confirmedRuleIssue(order) };
  }
  try {
    const post = await readAccountAfterGenericSettled(runtime, runtime.client(), [{ order, settledAt: now() }], beforeOwnedMap);
    requireOwned(book.state, post, now());
  } catch (error) {
    const reason = error instanceof ContractError ? error.message : '一键平衡成交后持仓暂未能核实';
    book.update(s => {
      s.job!.status = 'review';
      s.job!.message = reason + '。请核对订单与持仓';
      s.job!.nextAt = null;
      s.job!.updatedAt = now();
    });
    return { status: 'pending', message: reason };
  }
  const actionLabel = preview.strategy === 'reduce' ? '只减平仓 ' : '补齐缺失腿 ';
  if (isPairCleanlyMatched(book.state, pair, order)) {
    const bothFlatAfterClose = book.state.job?.plan.action === 'close'
      && new D(ownedQtyFor(book.state, pair.legA.symbol)).isZero()
      && new D(ownedQtyFor(book.state, pair.legB.symbol)).isZero();
    const doneAfter = new D(book.state.job?.done ?? '0');
    const finished = Boolean(book.state.job && (doneAfter.gte(book.state.job.plan.qty) || bothFlatAfterClose));
    const msg = '双腿已一键平衡并核实持仓（' + actionLabel + order.filled + '）';
    book.update(s => {
      s.inBatch = false;
      delete s.job!.genericRepair;
      const keepStopped = Boolean(s.job!.stopRequested) || s.job!.status === 'stopped';
      s.job!.status = finished ? 'completed' : keepStopped ? 'stopped' : 'paused';
      s.job!.message = msg;
      s.job!.nextAt = null;
      s.job!.updatedAt = now();
    });
    return { status: 'done', matched: true, message: msg };
  }
  const msg = '已执行一键平衡（' + actionLabel + order.filled + '），仍有剩余残腿，可继续一键平衡';
  book.update(s => {
    s.inBatch = false;
    s.job!.status = 'review';
    s.job!.message = msg;
    s.job!.nextAt = null;
    s.job!.updatedAt = now();
  });
  return { status: 'done', matched: false, message: msg };
}

export async function reconcileGenericPending(runtime: Runtime): Promise<string> {
  return (await reconcileGenericAccount(runtime)).message;
}

// 持仓数量相等不能消除本批任一原号已存的成交争议。
function checkRecoveredBatch(book: Book, fence: ReturnType<typeof hedgeCloseFence>) {
  const message = disputedFirstMessage(book);
  if (message) throw conflict(message);
  const batch = book.state.job?.genericRepair?.batch;
  if (batch && book.batchHedges(batch).some(o => book.hedgeDisputed(o.text))) throw conflict(HEDGE_DISPUTE);
  fence?.beforePositions();
}

// Only this reconciliation pass may use the post-settlement account to
// transition back to running. Every actual order gets a fresh preflight.
export async function reconcileGenericAccount(runtime: Runtime) {
  const { book, client, now } = runtime;
  const api = client();
  const wasGranted = book.state.job?.autoResume?.generic;
  if (book.state.job?.pending) {
    const beforeOwned = ownedSymbolMap(book.state.owned, book.state.ownedBySymbol);
    const canAutoCancel = isMakerTif(book.state.job.pending.tif)
      && !book.evidence.pendingConflict && !book.evidence.pendingIdentityConflict;
    const stream = watchPendingOrder(runtime, book.state.job.id, book.state.job.pending.text);
    const events = stream?.events;
    let order: Order;
    try {
      order = await resolvePendingOrder(runtime, api, canAutoCancel
        ? { waitMs: 5000, cancelNow: true, events }
        : events ? { events } : undefined);
    } finally {
      stream?.detach();
    }
    const fence = hedgeCloseFence(book, wasGranted);
    if (fence && hasPrivateRead(book)) await runtime.reads.settleJob(fence.jobId, fence.beforePositions);
    const acc = await readAccountAfterGenericSettled(runtime, api, [{ order, settledAt: now() }], beforeOwned);
    checkRecoveredBatch(book, fence);
    verifyBatchPositions(runtime, acc, 'repair');
    requireOwned(book.state, acc, now());
    const pair = book.state.job ? resolvePair(book.state.job.plan) : null;
    const isMatched = !pair || isPairCleanlyMatched(book.state, pair, order);
    const doneAfter = book.state.job ? new D(book.state.job.done) : new D(0);
    const bothFlatAfterClose = Boolean(
      book.state.job && pair && book.state.job.plan.action === 'close'
      && new D(ownedQtyFor(book.state, pair.legA.symbol)).isZero()
      && new D(ownedQtyFor(book.state, pair.legB.symbol)).isZero(),
    );
    const finished = Boolean(isMatched && book.state.job && (doneAfter.gte(book.state.job.plan.qty) || bothFlatAfterClose));
    book.update(s => {
      s.inBatch = false;
      if (isMatched) delete s.job!.genericRepair;
      const keepStopped = Boolean(s.job!.stopRequested) || s.job!.status === 'stopped';
      s.job!.status = finished ? 'completed' : isMatched ? (keepStopped ? 'stopped' : 'paused') : 'review';
      s.job!.message = finished
        ? `已核清委托 ${order.id}（成交 ${order.filled}），双腿计划已完成`
        : isMatched
          ? (keepStopped
            ? `已核清委托 ${order.id}（成交 ${order.filled}），任务已停止`
            : `已核清委托 ${order.id}（成交 ${order.filled}），请核对两腿持仓后决定继续或对齐`)
          : `已核清委托 ${order.id}（成交 ${order.filled}），当前存在残腿，请对齐或平仓`;
      if (s.job!.status === 'paused') s.job!.message = rejectPause(s.job!) ?? s.job!.message;
      s.job!.nextAt = null;
      s.job!.updatedAt = now();
    });
    return { message: `已核清 ${order.id}`, account: acc, revision: book.revision };
  }
  const fence = hedgeCloseFence(book, wasGranted);
  if (fence && hasPrivateRead(book)) await runtime.reads.settleJob(fence.jobId, fence.beforePositions);
  const acc = await api.account();
  checkRecoveredBatch(book, fence);
  verifyBatchPositions(runtime, acc, 'repair');
  requireOwned(book.state, acc, now());
  const pair = book.state.job ? resolvePair(book.state.job.plan) : null;
  const isMatched = !pair || isPairCleanlyMatched(book.state, pair);
  const doneAfter = book.state.job ? new D(book.state.job.done) : new D(0);
  const bothFlatAfterClose = Boolean(
    book.state.job && pair && book.state.job.plan.action === 'close'
    && new D(ownedQtyFor(book.state, pair.legA.symbol)).isZero()
    && new D(ownedQtyFor(book.state, pair.legB.symbol)).isZero(),
  );
  const finished = Boolean(isMatched && book.state.job && (doneAfter.gte(book.state.job.plan.qty) || bothFlatAfterClose));
  book.update(s => {
    s.inBatch = false;
    if (s.job && isMatched) delete s.job.genericRepair;
    if (s.job && s.job.status === 'review') {
      const keepStopped = Boolean(s.job.stopRequested);
      s.job.status = finished ? 'completed' : isMatched ? (keepStopped ? 'stopped' : 'paused') : 'review';
      s.job.message = finished
        ? '实仓与账本一致，双腿计划已完成'
        : isMatched
          ? (keepStopped ? '实仓与账本一致，任务已停止' : '实仓与账本一致，已解除待核状态')
          : '实仓与账本一致，但存在残腿，请对齐或平仓';
      if (s.job.status === 'paused') s.job.message = rejectPause(s.job) ?? s.job.message;
      s.job.nextAt = null;
      s.job.updatedAt = now();
    }
  });
  return { message: isMatched ? '实仓与账本一致' : '实仓与账本一致（存在残腿）', account: acc, revision: book.revision };
}
