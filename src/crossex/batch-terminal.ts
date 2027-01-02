import { recordOpeningTime } from './batch-positions.ts';
import { MAX_GENERIC_REPRICES, netProgress } from './batch-rules.ts';
import { recordRollback, settleBatchOrder } from './batch-budget.ts';
import { recordFirstLegResult } from './entry-rejects.ts';
import { confirmedRouterFailure, LIGHTER_ORDER_LIMIT, LIGHTER_ORDER_LIMIT_MESSAGE } from './client.ts';
import { validateReport, watchEvidence } from './evidence.ts';
import { D } from './guards.ts';
import { emptyEvidence, type Book, type Ledger } from './ledger.ts';
import { hasContinuousReprice, intentSymbol, ownedQtyFor, resolvePair, setOwnedSymbol, splitOpenPlan } from './pair.ts';
import { isGenericChildOrder, isGenericFirstText, isGenericHedgeText, isMakerTif } from './order-identity.ts';
import type { Job, MakerAssetChecks, MakerCancelReason, MakerStats, Order } from './types.ts';

export interface MakerReceipts {
  live: () => boolean;
  accepted?: string;
  acceptedAt?: number;
  cancelled?: string;
  uncertain?: boolean;
}

// A complete push is a hint to re-read the original order, never a settlement.
export interface OrderEvents {
  live: () => boolean;
  terminal?: Order;
  wake?: () => void;
  armAssetTimeout?: (until: number, expire: () => void) => (() => void) | undefined;
  rejectAsset?: () => void;
}

export interface PendingOptions {
  waitMs?: number;
  cancelBy?: number;
  refreshCancelBy?: (deadline: number, canWake: () => boolean) => Promise<number | null>;
  checkAsset?: (deadline: number, canWake: () => boolean) => Promise<void> | undefined;
  assetPending?: () => boolean;
  assetChecks?: MakerAssetChecks;
  cancelNow?: boolean;
  cancelReason?: () => MakerCancelReason;
  cancelledFor?: MakerCancelReason;
  repricing?: () => boolean;
  shouldStop?: () => boolean;
  sleep?: (ms: number) => Promise<void>;
  pollSleep?: (ms: number) => Promise<void>;
  receipts?: MakerReceipts;
  events?: OrderEvents;
  onBeforeSettle?: (pendingTrades: Record<string, { tradeId?: string; orderId?: string; filled?: string; tradePrice?: string; at?: number }>, terminal: Order) => void;
}

export function pauseLighterLimit(job: Job, code?: string) {
  if (code !== LIGHTER_ORDER_LIMIT) return;
  delete job.autoResume;
  if (job.status === 'running') job.status = 'paused';
  job.nextAt = null;
  job.message = LIGHTER_ORDER_LIMIT_MESSAGE;
}

export function confirmedMakerCancel(order: Order, receipts?: MakerReceipts) {
  return !!receipts && !receipts.uncertain && receipts.accepted === order.id && receipts.cancelled === order.id &&
    order.status === 'CANCELLED' && order.makerZero === 'cancel';
}

export function applyGenericTerminal(s: Ledger, order: Order, now: number, repricing = false, receipts?: MakerReceipts) {
  const job = s.job!;
  const pair = resolvePair(job.plan);
  const sym = intentSymbol(order);
  const filled = new D(order.filled);
  // Decide in the terminal transaction. Recovery without the original receipts
  // still consumes the bounded budget, even if the plan allows continuous repricing.
  if (repricing && filled.isZero() && isMakerTif(order.tif) && isGenericFirstText(order.text) && order.status === 'CANCELLED') {
    const continuous = order.tif === 'POC' && order.text.startsWith('cx-m-') &&
      receipts?.live() && confirmedMakerCancel(order, receipts) && hasContinuousReprice(job);
    job.chaseCount = continuous ? 0 : (job.chaseCount ?? 0) + 1;
    if (job.chaseCount > MAX_GENERIC_REPRICES) {
      delete job.autoResume;
      // markRestart can grant a running task a new recovery even without a saved grant.
      if (job.status === 'running') job.status = 'paused';
      job.nextAt = null;
      job.message = '连续追价已达上限，请复核';
    }
  }
  const { repair, rollback } = settleBatchOrder(s, order, now, filled, confirmedRouterFailure(order));
  if (filled.gt(0)) {
    if (repair && !order.reduceOnly) recordOpeningTime(s, repair, order, pair);
    const prev = new D(ownedQtyFor(s, sym));
    const delta = order.side === 'BUY' ? filled : filled.neg();
    setOwnedSymbol(s, sym, prev.plus(delta).toFixed());
    if (job.hedgeCheck && isGenericFirstText(order.text)) job.hedgeCheck.firstAt ??= Math.min(now, order.at);
    if (sym === pair.legA.symbol) job.done = netProgress(job, order, filled, rollback);
    if (rollback && job.autoResume) recordRollback(s, pair, order, repair!, now);
    if (isGenericHedgeText(order.text) && (!repair || new D(repair.hedged).eq(filled))) {
      job.batches += 1;
    }
  }
  job.pending = null;
  Object.assign(s, emptyEvidence());
  s.pendingAt = null;
  job.lastOrders = [order, ...job.lastOrders].slice(0, 20);
  if (isGenericFirstText(order.text)) recordFirstLegResult(job, order);
  if (filled.isZero()) pauseLighterLimit(job, order.rejectionCode);
  job.updatedAt = now;
}

type Watch = NonNullable<ReturnType<typeof watchEvidence>>;

// 只计原号核清的首腿，保留部分成交。连续同价按两个相邻的零成撤单统计，不从同价推断原因。
function recordQueueResult(job: Job, order: Order, at: number, checks?: MakerAssetChecks) {
  const stats: MakerStats = job.makerStats ??= {
    since: at, settled: 0, withFill: 0, zeroCancelled: 0, samePrice: 0, zeroReasons: {},
  };
  const previous = job.lastOrders[0];
  if (checks) for (const key of Object.keys(checks) as (keyof MakerAssetChecks)[]) {
    const totals = stats.assetChecks ??= {};
    totals[key] = (totals[key] ?? 0) + checks[key]!;
  }
  if (order.filled !== '0') stats.withFill++;
  else if (order.status === 'CANCELLED') {
    stats.zeroCancelled++;
    const reason = order.makerCancel ?? 'unknown';
    stats.zeroReasons[reason] = (stats.zeroReasons[reason] ?? 0) + 1;
    if (stats.settled && previous?.status === 'CANCELLED' && previous.terminal && previous.filled === '0' &&
        previous.tif === 'POC' && !previous.reduceOnly && previous.side === order.side &&
        previous.venue === order.venue && intentSymbol(previous) === intentSymbol(order) &&
        previous.text !== order.text && previous.price === order.price) stats.samePrice++;
  }
  stats.settled++;
}

// 仅在 reads.settle 的同步回调内调用。此时仍须读取最新反证，先核实再落盘。
export function settleMakerTerminal(book: Book, now: () => number, terminal: Order, opts?: PendingOptions) {
  validateReport(book, terminal);
  opts?.onBeforeSettle?.(book.evidence.pendingTrades, terminal);
  // A recovered maker has lost the in-memory reason for its cancellation.
  const repricing = opts?.repricing?.() ?? Boolean(opts?.cancelNow);
  const plan = book.state.job!.plan;
  const track = plan.mode === 'maker' && splitOpenPlan(plan) && terminal.tif === 'POC' &&
    isGenericFirstText(terminal.text) && !terminal.reduceOnly;
  const order = track && terminal.status === 'CANCELLED'
    ? { ...terminal, makerCancel: opts?.cancelledFor ?? 'unknown' as const } : terminal;
  book.update(s => {
    const at = now();
    if (track) recordQueueResult(s.job!, order, at, opts?.assetChecks);
    applyGenericTerminal(s, order, at, repricing, opts?.receipts);
  }, undefined, order);
}

export function settleImmediateTerminal(book: Book, now: () => number, order: Order, watch: Watch, opts?: PendingOptions) {
  const s = book.state, repair = s.job?.genericRepair;
  if (repair && isGenericChildOrder(order.text) &&
      (!isGenericChildOrder(order.text, repair.batch) || book.hasBatchHedgeId(repair.batch, order) ||
        (confirmedRouterFailure(order) && (s.pendingRouterOutcome !== 'busy' || s.pendingAt === null ||
          order.at < s.pendingAt - 1000 || order.at > now() + 1000 || s.pendingIdentityConflict ||
          s.pendingOrderRegressed || s.pendingPositive)))) {
    watch.record([{ conflict: true }]);
  }
  validateReport(book, order);
  opts?.onBeforeSettle?.(book.evidence.pendingTrades, order);
  const ref = book.state.hedgeReference;
  const execution = ref?.text === order.text && isGenericHedgeText(order.text)
    ? { ...order, hedgeReferencePx: ref.px } : order;
  book.update(s => applyGenericTerminal(s, order, now()), undefined, execution);
}
