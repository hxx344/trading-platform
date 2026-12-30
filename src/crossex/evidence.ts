import { alreadyCaptured, beforeRebalanceWindow, candidateAliases, classify, collectEvidence, confirmedPartialCancel, evidenceRows, orderUid, pushedOrder, type EvidenceRow } from './client.ts';
import { MISSING_REASON } from './rejection-reason.ts';
import { D } from './guards.ts';
import { conflict, markDisputedHedge, type Book, type EvidenceSlot as Slot, type PendingEvidence } from './ledger.ts';
import { intentSymbol } from './pair.ts';
import { isGenericChildOrder, isGenericFirstText, isGenericLimitIoc, isIncrementalOrder, isMakerMode, isMarketOrder } from './types.ts';
import type { EvidenceWatch, Observation, Order, ReadBatch, ReadWatch, Trade } from './types.ts';

type ActiveRead = { uid: string; jobId?: string; slot: Slot; aliases(orderId: string): Observation[] };
const intentFor = (book: Book, slot: Slot) =>
  slot === 'rebalance' ? book.state.rebalance?.pending?.intent : book.state.job?.[slot];
const evidence = (book: Book, slot: Slot) =>
  slot === 'rebalance' ? book.rebalanceEvidence : slot === 'ioc' ? book.iocEvidence : book.evidence;
const inFlight = new WeakMap<Book, Map<Promise<void>, ActiveRead>>();
type RouterObserver = {
  capture(data: unknown, trade: boolean): void;
};
const routerObservers = new WeakMap<Book, RouterObserver>();
// 按当前绑定查询所有已开始的近期读取。它们可能早于首腿意图，不能在读起点固定观察者。
// 首腿核实后，任何对冲原号的反证都可能改变尚可补差的数量。
function routerReads(book: Book) {
  const { binding, bindingVersion, job } = book.state;
  const waits: Promise<void>[] = [];
  // 单批对冲没有自动补差授权，人工全平交接也必须等同绑定的跨组历史返回。
  if (!binding || (!job?.genericRepair?.first &&
      !(job?.status === 'review' && job.pending && isGenericLimitIoc(job.pending)))) return waits;
  for (const [wait, read] of book.accountReads) {
    if (read.uid === binding.uid && read.bindingVersion === bindingVersion) waits.push(wait);
  }
  return waits;
}
export const hasPrivateRead = (book: Book) => Boolean(inFlight.get(book)?.size || routerReads(book).length);
const MAX_ALIASES = 2048; // Full open orders and two 100-row history pages, plus concurrent pushes.
export const FULL_FILL_TIME_SKEW_MS = 10_000;
const Exact = D.clone({ precision: 144 });

type PartialReport = NonNullable<PendingEvidence['pendingPartialAmounts']>[string];
function timedReport(value: PartialReport): value is Exclude<PartialReport, string> {
  return !!value && typeof value === 'object' && typeof value.amount === 'string' &&
    Number.isSafeInteger(value.firstAt) && Number.isSafeInteger(value.lastAt) && value.firstAt <= value.lastAt;
}

// 只为部分撤单的跨通道核对保留回报。先到的终态不能遮住后到的中间进度。
function mergePartialReport(reports: Record<string, PartialReport>, row: Observation) {
  const { filled, at, orderAvg, orderAmount } = row;
  if (filled === undefined && !row.positive && !at) return;
  if (!filled || !at || !Number.isSafeInteger(at) || (filled === '0' ? row.positive : !orderAvg)) return 'unsafe';
  const amount = new Exact(filled).times(orderAvg ?? 0).toFixed();
  if (orderAmount && amount !== orderAmount) return 'unsafe';
  if (!Object.hasOwn(reports, filled)) {
    if (Object.keys(reports).length >= MAX_ALIASES) return 'unsafe';
    reports[filled] = { amount, firstAt: at, lastAt: at };
  } else {
    const prior = reports[filled];
    if (!timedReport(prior) || prior.amount !== amount) return 'unsafe';
    if (at >= prior.firstAt && at <= prior.lastAt) return;
    reports[filled] = { amount, firstAt: Math.min(prior.firstAt, at), lastAt: Math.max(prior.lastAt, at) };
  }
  return 'updated';
}

type HedgeTerminal = NonNullable<Observation['hedgeTerminal']>;
function inconsistentTerminal(a: HedgeTerminal, b: { status: string; filled?: string; average?: string | null }) {
  return a.status !== b.status || (a.filled != null && b.filled != null && !new D(a.filled).eq(b.filled)) ||
    (a.average != null && b.average != null && !new D(a.average).eq(b.average));
}

// One intent owns this set. New information may only raise either bound or veto settlement.
// Never add the cumulative order report to the per-trade total.
function merge(book: Book, slot: Slot, rows: readonly Observation[], readDelta = 0, aliases: readonly Observation[] = [], provisional = false) {
  if (!rows.length && !readDelta && !aliases.length) return;
  const old = evidence(book, slot)!;
  const intent = intentFor(book, slot)!;
  const limit = new D(intent.qty);
  const ids = new Set(rows.flatMap(row => row.orderId ?? []));
  const pendingId = old.pendingId ?? (ids.size === 1 ? [...ids][0] : null);
  const buffered = [...old.pendingAliases ?? []];
  let overflow = false;
  // A POST, lookup or another read can first identify rows that arrived without
  // a text. Commit their bounds with the ID, before any sibling needs to finish.
  if (!old.pendingId && pendingId) {
    const extra = [...(inFlight.get(book)?.values() ?? [])].flatMap(read => read.slot === slot ? read.aliases(pendingId) : []);
    rows = [...rows, ...extra, ...buffered.filter(row => row.orderId === pendingId)];
  } else if (!pendingId && aliases.length && !old.pendingIdentityConflict) {
    const keys = new Set(buffered.map(row => JSON.stringify(row)));
    for (const row of aliases) {
      const key = JSON.stringify(row);
      if (keys.has(key)) continue;
      if (buffered.length >= MAX_ALIASES) { overflow = true; break; }
      keys.add(key);
      buffered.push(row);
    }
  }
  const trades = { ...old.pendingTrades };
  let latest = old.pendingUpdate, floor = new D(old.pendingFill);
  let nonTrade = old.pendingNonTradeUpdate ?? old.pendingUpdate, partialUnsafe = !!old.pendingPartialUnsafe;
  const partialAmounts = { ...old.pendingPartialAmounts };
  const trackPartial = slot === 'pending' && (isGenericFirstText(intent.text) || isGenericChildOrder(intent.text));
  let partialChanged = false;
  if (trackPartial && ((old.pendingNonTradeUpdate === undefined && old.orderEvidence) ||
      (old.pendingOrderUpdate && !Object.hasOwn(partialAmounts, old.pendingOrderFill ?? '0')))) partialUnsafe = true;
  let latestOrder = old.pendingOrderUpdate ?? 0, latestOrderFill = old.pendingOrderFill ?? '0';
  let latestOrderAvg = old.pendingOrderAvg ?? null, orderRegressed = Boolean(old.pendingOrderRegressed);
  let positive = old.pendingPositive, disputed = old.pendingConflict, changed = false;
  let routerOutcome = old.pendingRouterOutcome;
  let terminal = old.pendingHedgeTerminal;
  // Never infer the cause of an existing conflict from later clean rows. Older
  // ledgers have no provenance and may have discarded an incompatible trade.
  let recheck = old.pendingMakerRecheck;
  function dispute(makerReport = false) {
    if (!makerReport || book.state.job?.autoResume?.checkingConflict) recheck = undefined;
    else if (!disputed) recheck = {};
    disputed = true;
  }
  // Two plausible exchange IDs in the first window cannot be resolved by picking
  // whichever one later returns a cancellation. Neither can supply a trusted size.
  const ambiguous = !old.pendingId && ids.size > 1;
  const vetoId = old.pendingVetoId ?? rows.find(o => o.vetoId)?.vetoId;
  const identityConflict = Boolean(old.pendingIdentityConflict || overflow || ambiguous ||
    (vetoId && ((pendingId && pendingId !== vetoId) || rows.some(o => o.vetoId && o.vetoId !== vetoId))) ||
    rows.some(row => row.identityConflict || (old.pendingId && row.orderId && row.orderId !== old.pendingId)));
  if (identityConflict) dispute();
  for (const row of rows) {
    if (old.pendingId && row.orderId && row.orderId !== old.pendingId) {
      dispute();
      if (row.positive || (row.filled && new D(row.filled).gt(0))) positive = true;
      continue;
    }
    if (row.conflict) dispute(slot === 'pending' && row.makerReportConflict === true);
    if (row.partialUnsafe) partialUnsafe = true;
    if (row.positive || (row.filled && new D(row.filled).gt(0))) positive = true;
    if (ambiguous) continue;
    if (row.hedgeTerminal) {
      if (terminal && inconsistentTerminal(terminal, row.hedgeTerminal)) dispute();
      else if (!terminal || (!terminal.filled && row.hedgeTerminal.filled) ||
          (!terminal.average && row.hedgeTerminal.average)) terminal = { ...terminal, ...row.hedgeTerminal };
    }
    if (row.routerOutcome && book.state.job?.genericRepair) {
      if (routerOutcome && routerOutcome !== row.routerOutcome) dispute();
      routerOutcome ??= row.routerOutcome;
    }
    if (row.at && Number.isSafeInteger(row.at)) latest = Math.max(latest, row.at);
    if (row.filled && new D(row.filled).gt(limit)) {
      dispute();
      continue;
    }
    if (!row.tradeId) {
      if (row.at && Number.isSafeInteger(row.at)) nonTrade = Math.max(nonTrade, row.at);
      if (row.filled) floor = D.max(floor, row.filled);
      // 并行读取的临时占位没有回报字段，收齐原始行后再逐行核实。
      if (trackPartial && !partialUnsafe && !provisional) {
        const result = mergePartialReport(partialAmounts, row);
        partialUnsafe = result === 'unsafe';
        partialChanged ||= result === 'updated';
      }
      if (row.at && Number.isSafeInteger(row.at) && row.filled !== undefined) {
        const fill = new D(row.filled);
        const rowAvg = row.orderAvg;
        const avgMismatch = (row.at === latestOrder || fill.eq(latestOrderFill)) && latestOrderAvg !== null &&
          rowAvg !== undefined && !new D(rowAvg).eq(latestOrderAvg);
        if (avgMismatch) partialUnsafe = true;
        const regressed = latestOrder > 0 && (
          (row.at > latestOrder && fill.lt(latestOrderFill)) ||
          (row.at < latestOrder && fill.gt(latestOrderFill)) ||
          (row.at === latestOrder && avgMismatch)
        );
        if (regressed) {
          orderRegressed = true;
        } else if (row.at > latestOrder || (row.at === latestOrder && fill.gt(latestOrderFill))) {
          latestOrder = row.at;
          latestOrderFill = fill.toFixed();
          latestOrderAvg = rowAvg ?? null;
        } else if (row.at === latestOrder && fill.eq(latestOrderFill) && latestOrderAvg === null && rowAvg !== undefined) {
          latestOrderAvg = rowAvg;
        }
      }
      continue;
    }
    const key = 'trade-' + row.tradeId;
    const prior = trades[key];
    if (prior && (['orderId', 'at', 'filled', 'tradePrice'] as const).some(field =>
      prior[field] !== undefined && row[field] !== undefined && prior[field] !== row[field])) {
      dispute();
      continue;
    }
    const next = { ...prior, ...row };
    if (!prior || Object.keys(next).length !== Object.keys(prior).length) {
      trades[key] = next;
      changed = true;
    }
  }
  if (changed) {
    const total = Object.values(trades).reduce((sum, trade) => sum.plus(trade.filled ?? '0'), new D(0));
    if (total.gt(limit)) dispute();
    else floor = D.max(floor, total);
  }
  const next: PendingEvidence = {
    pendingHedgeTerminal: terminal,
    pendingVetoId: vetoId,
    pendingRouterOutcome: routerOutcome,
    pendingId, pendingFill: floor.toFixed(), pendingUpdate: latest,
    pendingNonTradeUpdate: nonTrade, pendingPartialUnsafe: partialUnsafe,
    pendingPartialAmounts: Object.keys(partialAmounts).length ? partialAmounts : undefined,
    pendingOrderUpdate: latestOrder, pendingOrderFill: latestOrderFill, pendingOrderAvg: latestOrderAvg,
    pendingOrderRegressed: orderRegressed,
    pendingPositive: positive,
    pendingConflict: disputed, pendingMakerRecheck: recheck, pendingIdentityConflict: identityConflict, pendingTrades: trades,
    pendingAliases: pendingId ? [] : buffered,
    orderEvidence: old.orderEvidence || rows.length > 0 || disputed,
    pendingReads: (old.pendingReads ?? 0) + readDelta,
  };
  if (buffered.length !== (old.pendingAliases?.length ?? 0) || readDelta || changed || partialChanged ||
      routerOutcome !== old.pendingRouterOutcome || terminal !== old.pendingHedgeTerminal ||
      next.orderEvidence !== old.orderEvidence || vetoId !== old.pendingVetoId || (identityConflict && !old.pendingIdentityConflict) ||
      pendingId !== old.pendingId || latest !== old.pendingUpdate ||
      (slot === 'pending' && (nonTrade !== (old.pendingNonTradeUpdate ?? old.pendingUpdate) || partialUnsafe !== !!old.pendingPartialUnsafe)) ||
      latestOrder !== (old.pendingOrderUpdate ?? 0) || latestOrderFill !== (old.pendingOrderFill ?? '0') ||
      latestOrderAvg !== (old.pendingOrderAvg ?? null) || orderRegressed !== Boolean(old.pendingOrderRegressed) ||
      positive !== old.pendingPositive || disputed !== old.pendingConflict || recheck !== old.pendingMakerRecheck || !floor.eq(old.pendingFill)) {
    book.saveEvidence(next, slot);
  }
}

// The socket validates the UID and subscribed symbols before delivery.
// At most one display hint per active slot. Neither the WS frame nor its classification
// can settle an order, authorize a repost or substitute for a fresh lookup.
type RejectHint = { binding: string; job: string; text: string; id: string; status: string; at: number; note: string };
const rejectHints = new WeakMap<Book, Partial<Record<'pending' | 'ioc', RejectHint>>>();
function rememberRejectHint(book: Book, slot: 'pending' | 'ioc', watch: EvidenceWatch, row: EvidenceRow['row']) {
  const { bindingVersion: binding, job } = book.state;
  if (!row.reason || (row.state !== 'REJECT' && row.state !== 'FAIL') || !watch.orderId ||
      row.order_id !== watch.orderId || !job || row.label || row.error) return;
  try {
    const order = pushedOrder(row, watch);
    const note = [order.rejectionCode, order.rejectionReason ?? order.rejection].filter(Boolean).join(' · ');
    if (!note || order.filled !== '0') return;
    const slots = rejectHints.get(book) ?? {};
    const { text, id, status, at } = order;
    const old = slots[slot];
    const same = old && old.binding === binding && old.job === job.id && old.text === text && old.id === id;
    if (same && old.at > at) return;
    const conflict = same && old.at === at && (old.status !== status || old.note !== note);
    slots[slot] = { binding, job: job.id, text, id, status, at, note: conflict ? '' : note };
    rejectHints.set(book, slots);
  } catch { /* Incomplete frames do not supply display text. */ }
}

// 未授权自动恢复时没有修复对象。只看在途批次刚结清的首腿，
// 或紧接它的同批第二腿，不能拿上批、手动平衡或其他任务作依据。
function settledFirst({ job, inBatch, bindingVersion, hedgeVeto }: Book['state']) {
  if (!job) return;
  const batch = job.genericRepair;
  if (batch) return batch.binding === bindingVersion ? batch.first : undefined;
  if (!inBatch || !hedgeVeto || job.ioc || job.pendingHedge) return;
  const [last, prior] = job.lastOrders;
  const first = last && isGenericFirstText(last.text) ? last : prior;
  if (!first?.terminal || !isGenericFirstText(first.text) || first.text.slice(5) !== hedgeVeto.batch || first.filled === '0') return;
  const child = job.pending ?? (first !== last ? last : undefined);
  if (child && !isGenericChildOrder(child.text, first.text.slice(5))) return;
  return first;
}

const FIRST_DISPUTE = '首腿原号迟到回报与结算记录冲突，已停止自动恢复，请人工核对原单及持仓';
export function disputedFirstMessage(book: Book) {
  const first = settledFirst(book.state);
  if (first && book.hedgeDisputed(first.text)) return FIRST_DISPUTE;
}

// 一笔普通撤单或部分成交也会决定下一单的数量。只验证反证，绝不据此改写原账。
function contradictsHedge(book: Book, order: Order, row: Record<string, unknown>, trade: boolean) {
  const { binding, job, hedgeVeto } = book.state;
  const batch = job!.genericRepair;
  const first = isGenericFirstText(order.text);
  const watch = { uid: binding!.uid, intent: order, orderId: order.id, record() {} };
  const { seen, conflict } = classify(watch, [{ row, trade }]);
  const fact = seen[0];
  if (conflict || !fact) return conflict;
  const filled = new D(order.filled);
  if ((fact.positive && filled.isZero()) || (fact.filled && filled.lt(fact.filled))) return true;
  if (!trade) {
    if (fact.routerOutcome === 'other' && batch?.routerRejects?.some(r => r.text === order.text)) return true;
    if (fact.hedgeTerminal && inconsistentTerminal(fact.hedgeTerminal, order)) return true;
    if (first && !row.state) return false; // 仅回显受理号或更新时间，不能据此改判终态。
    return !!(fact.at && fact.at > order.at && row.state !== order.status);
  }
  // 部分撤单只能回放结清前已经核实的同一笔；新编号、缺项或改量改价仍须停发。
  const prior = hedgeVeto?.trades?.[order.text] ?? {};
  if (order.status === 'CANCELLED' && fact.at === order.at + 1) {
    const old = fact.tradeId && prior['trade-' + fact.tradeId];
    return !old || !fact.verifiedTrade || fact.orderId !== order.id || old.at !== fact.at ||
      old.filled !== fact.filled || !old.tradePrice || old.tradePrice !== fact.tradePrice;
  }
  const skew = order.status === 'FILLED' && filled.eq(order.qty) ? FULL_FILL_TIME_SKEW_MS : 0;
  if (fact.at && fact.at > order.at + skew) return true;
  const batchId = batch?.batch ?? hedgeVeto?.batch;
  if (!batchId || !fact.tradeId || !fact.filled || !new D(fact.filled).gt(0)) return !first;
  const key = 'trade-' + fact.tradeId;
  const old = prior[key];
  if (old) {
    if (!new D(old.filled).eq(fact.filled) || (old.at && fact.at && old.at !== fact.at) ||
        (old.tradePrice && fact.tradePrice && !new D(old.tradePrice).eq(fact.tradePrice))) return true;
    if ((old.at || !fact.at) && (old.tradePrice || !fact.tradePrice)) return false;
  } else {
    const trades = Object.values(prior);
    if (trades.length >= MAX_ALIASES || trades.reduce((sum, t) => sum.plus(t.filled), new D(fact.filled)).gt(filled)) return true;
  }
  const next = { filled: fact.filled, at: old?.at ?? fact.at, tradePrice: old?.tradePrice ?? fact.tradePrice };
  book.update(s => {
    const veto = s.hedgeVeto ??= { batch: batchId };
    ((veto.trades ??= {})[order.text] ??= {})[key] = next;
  });
  return false;
}

export function checkLateRouterEvidence(book: Book, row: Record<string, unknown>, trade: boolean, now: number) {
  const { binding, job, hedgeVeto } = book.state;
  const batch = job?.genericRepair;
  const first = settledFirst(book.state);
  if (!binding || !job || !first || orderUid(row, binding.uid, first) === 'other') return;
  const matches = (text: string) => row.text === text || row.client_order_id === text;
  const refused = batch && hedgeVeto?.batch === batch.batch && hedgeVeto.refused?.some(matches);
  const firstConflict = (matches(first.text) || row.order_id === first.id) &&
    contradictsHedge(book, first, row, trade);
  // 同步拒绝没有执行记录，以已入账的首腿标记整批争议，不伪造成交。
  const prior = refused || firstConflict ? first : batch && book.batchHedges(batch.batch).find(o =>
    (matches(o.text) || (row.order_id === o.id && (row.symbol == null || row.symbol === intentSymbol(o)) &&
      (row.exchange_type == null || row.exchange_type === o.venue))) && contradictsHedge(book, o, row, trade));
  if (!prior || (!job.autoResume?.generic && book.hedgeDisputed(prior.text))) return;
  book.update(s => {
    const j = s.job!;
    markDisputedHedge(s, prior);
    if (!j.autoResume?.generic && !(firstConflict && (j.status === 'running' || j.status === 'review'))) return;
    delete j.autoResume;
    j.status = 'review';
    j.nextAt = null;
    j.updatedAt = now;
    j.message = firstConflict ? FIRST_DISPUTE : '对冲原号迟到回报与结算记录冲突，已停止自动恢复，请人工核对原单及持仓';
  });
}

export function capturePush(book: Book, data: unknown, trade: boolean) {
  const rows = evidenceRows(data, trade);
  for (const slot of ['pending', 'ioc', 'rebalance'] as const) {
    const watch = watchEvidence(book, slot);
    if (!watch) continue;
    collectEvidence(watch, rows);
    if (!trade && slot !== 'rebalance') {
      for (const { row } of rows) rememberRejectHint(book, slot, watch, row);
    }
  }
}

export function hasUnboundPendingCandidate(
  current: Pick<PendingEvidence, 'pendingId' | 'pendingAliases'> | null | undefined,
  sentAt: number | null | undefined,
): boolean {
  return Boolean(
    current && !current.pendingId &&
    current.pendingAliases?.some(row => !row.identityConflict && !beforeRebalanceWindow(row.at, sentAt ?? undefined)),
  );
}

// A same-UID key rotation during the read does not erase execution evidence. Ignore
// responses for a retired intent, another account, or a job that has already settled.
export function watchEvidence(book: Book, slot: Slot = 'pending'): EvidenceWatch | undefined {
  const { binding, job, pendingAt } = book.state;
  const intent = intentFor(book, slot);
  if (!binding || !intent) return;
  const rebalanceSentAt = slot === 'rebalance'
    ? book.state.rebalance!.pending!.sentAt
    : slot === 'pending' && pendingAt !== null
      ? pendingAt
      : undefined;
  return {
    uid: binding.uid, intent,
    ...(rebalanceSentAt !== undefined ? { rebalanceSentAt } : {}),
    get orderId() { return evidence(book, slot)?.pendingId ?? null; },
    record(rows, aliases) {
      const s = book.state;
      if (s.binding?.uid === binding.uid && (slot === 'rebalance' || s.job?.id === job?.id)
          && intentFor(book, slot)?.text === intent.text) {
        merge(book, slot, rows, 0, aliases);
      }
    },
  };
}

// Project adapters' parsed rows onto the same fields as raw Gate responses. Never
// authorize a fill here: only an exact, validated terminal lookup can settle one.
export function rememberEvidence(watch: ReadWatch | undefined, orders: readonly Order[], trades: readonly Trade[] = []) {
  if (!watch) return;
  const rows = (alreadyCaptured(watch, orders) ? [] : orders).map(o => ({
    text: o.text, order_id: o.id, side: o.side, exchange_type: o.venue, reduce_only: String(o.reduceOnly),
    symbol: intentSymbol(o),
    type: o.orderType ?? 'LIMIT',
    time_in_force: o.orderType === 'MARKET' ? (o.tif ?? 'UNVERIFIED') : o.tif,
    qty: o.qty, price: o.price, executed_qty: o.filled, executed_avg_price: o.average, executed_amount: o.executedAmount, update_time: String(o.at),
  }));
  const fills = (alreadyCaptured(watch, trades) ? [] : trades).map(t => ({
    text: t.text, order_id: t.orderId, side: t.side, exchange_type: t.venue,
    symbol: intentSymbol(t),
    transaction_id: t.id, qty: t.qty, price: t.price, create_time: String(t.at),
  }));
  if ('capture' in watch) {
    watch.capture(rows, false);
    watch.capture(fills, true);
  } else {
    const parsed = [...evidenceRows(rows, false), ...evidenceRows(fills, true)];
    collectEvidence(watch, parsed);
  }
}

// One registration spans only the parallel private calls, never public prices or
// a recursive state refresh. FOK keeps the request-scoped replay buffer to detect
// ambiguous IDs across parallel responses while persisting textless candidates.
export function privateReads(book: Book, now = Date.now, onRouterError?: () => void, peers: () => Book[] = () => []) {
  const active = inFlight.get(book) ?? new Map<Promise<void>, ActiveRead>();
  inFlight.set(book, active);
  let closing = false;

  // 另一个组合看到的账户行只能否决。不能为本组绑定受理号、确认拒单或入账成交。
  function veto(data: unknown, trade: boolean) {
    const job = book.state.job;
    if (!job || (!job.genericRepair && !book.state.inBatch)) return;
    try {
      const rows = evidenceRows(data, trade);
      if (settledFirst(book.state)) {
        for (const { row } of rows) checkLateRouterEvidence(book, row, trade, now());
      }
      // 单批 IOC 落盘后即须接收反证，不能等 POST 失败转入待核再开始观察。
      if (!job.pending || (!isGenericFirstText(job.pending.text) &&
          !(book.state.inBatch && isGenericLimitIoc(job.pending)) &&
          !(job.genericRepair && isGenericChildOrder(job.pending.text, job.genericRepair.batch)))) return;
      const target = watchEvidence(book);
      if (!target) return;
      // 下限只否决少报，不能绑定 ID 或确认拒单。逐笔与订单累计取较大值。
      const negative = ({ orderId, routerOutcome, verifiedTrade: _proof, ...fact }: Observation): Observation => ({
        ...fact, ...(orderId && { vetoId: orderId }),
        ...(routerOutcome === 'other' && { routerOutcome }),
      });
      const seen = classify(target, rows).seen.map(negative);
      const aliases = !target.orderId ? candidateAliases(target, rows).map(o =>
        ({ ...negative(o), orderId: o.orderId })) : [];
      if (seen.length || aliases.length) target.record(seen, aliases);
    } catch (error) { onRouterError?.(); throw error; }
  }

  function beginSlot(slot: Slot, share = false) {
    if (closing) throw conflict('委托结清核对中，请稍后刷新账户');
    const { binding, bindingVersion, job } = book.state;
    if (!binding || (!job && slot !== 'rebalance')) return;
    const uid = binding.uid, jobId = slot === 'rebalance' ? undefined : job!.id;
    const initialId = evidence(book, slot)?.pendingId ?? null;
    let text = intentFor(book, slot)?.text;
    const lines: EvidenceRow[] = [];
    let done!: () => void;
    const wait = new Promise<void>(resolve => { done = resolve; });
    function current() {
      const live = book.state;
      const intent = intentFor(book, slot);
      if (live.binding?.uid !== uid || (slot !== 'rebalance' && live.job?.id !== jobId) || !intent) return;
      text ??= intent.text;
      return intent.text === text ? watchEvidence(book, slot) : undefined;
    }
    if (share) book.accountReads.set(wait, { uid, bindingVersion });
    active.set(wait, {
      uid, jobId, slot,
      aliases(orderId) {
        if (initialId || !lines.length) return [];
        const target = current();
        if (!target) return [];
        const matches = lines.filter(({ row }) => row.order_id === orderId);
        return candidateAliases(target, matches);
      },
    });
    let openDone = false, historyDone = false, marked = false;
    const watch: ReadBatch = {
      uid,
      record(rows, aliases) { if (text || active.has(wait)) current()?.record(rows, aliases); },
      openOrdersDone() { openDone = true; if (historyDone) finish(); },
      capture(data, trade) {
        if (!active.has(wait)) return;
        if (share && book.state.binding?.uid === uid && book.state.bindingVersion === bindingVersion) {
          try { routerVeto(data, trade); }
          catch { /* 对应组合已停发，本组仍需采集当前委托证据。 */ }
          if (slot !== 'pending' || book.state.job?.id !== jobId ||
              (text && text !== book.state.job?.pending?.text)) veto(data, trade);
        }
        // A reviewed job still receives history with no pending intent, or
        // with a different one. Check prior IDs before filtering on current().
        const live = book.state;
        if (slot === 'pending' && live.job?.id === jobId && live.binding?.uid === uid &&
            live.bindingVersion === bindingVersion && settledFirst(live)) {
          try {
            for (const { row } of evidenceRows(data, trade)) checkLateRouterEvidence(book, row, trade, now());
          } catch (error) { onRouterError?.(); throw error; }
        }
        const target = current();
        if (!target) return;
        const rows = evidenceRows(data, trade);
        if (slot === 'rebalance' || isIncrementalOrder(target.intent)) {
          collectEvidence(target, rows);
          return;
        }
        lines.push(...rows);
        // Persist the veto immediately even when a sibling request is still pending.
        // Bind an exchange ID only after examining all candidates together.
        const { seen } = classify({ ...target, orderId: initialId }, rows, undefined, target.orderId);
        const aliases = !initialId && !target.orderId && !seen.some(row => row.orderId)
          ? candidateAliases(target, rows)
          : [];
        if (!seen.length) {
          if (aliases.length) merge(book, slot, [], 0, aliases);
          return;
        }
        if (initialId) return target.record(seen);
        // Until all aliases are resolved, persist one hold per overlapping read.
        // An interruption must not turn a partial batch into weaker evidence.
        const idConflict = new Set(seen.flatMap(row => row.orderId ?? [])).size > 1
          || Boolean(target.orderId && seen.some(row => row.orderId && row.orderId !== target.orderId));
        const add = !marked && seen.some(row => row.orderId || row.positive || row.at);
        marked ||= add;
        merge(book, slot, [{ positive: seen.some(row => row.positive), conflict: seen.some(row => row.conflict),
          identityConflict: idConflict || seen.some(row => row.identityConflict) }], add ? 1 : 0, aliases, true);
      },
    };
    function finish() {
      if (!active.delete(wait)) return;
      if (share) book.accountReads.delete(wait);
      try {
        const target = current();
        if (!target || !lines.length) return;
        const { seen } = classify({ ...target, orderId: initialId }, lines, undefined, target.orderId);
        if (!initialId && target.orderId && seen.some(row => row.orderId && row.orderId !== target.orderId)) {
          merge(book, slot, [{ conflict: true, identityConflict: true, positive: seen.some(row => row.positive) }], marked ? -1 : 0);
        } else merge(book, slot, seen, marked ? -1 : 0);
      } finally {
        lines.length = 0;
        done();
      }
    }
    return {
      watch, finish,
      historyDone() { historyDone = true; if (openDone) finish(); },
    };
  }

  function begin() {
    // A rebalance can start without a job, or while the last completed job is
    // still displayed. Cover reads already in flight when the intent is saved.
    const { job, rebalance } = book.state;
    if (!job || rebalance?.pending) return beginSlot('rebalance', true);
    const first = beginSlot('pending', true);
    if (!first) return;
    const second = isMakerMode(job.plan.mode) ? beginSlot('ioc') : undefined;
    const reb = !job.pending && !job.ioc ? beginSlot('rebalance') : undefined;
    if (!second && !reb) return first;
    const each = (fn: (read: NonNullable<typeof first>) => void) => {
      try { fn(first); } finally {
        try { if (second) fn(second); } finally { if (reb) fn(reb); }
      }
    };
    const watch: ReadBatch = {
      uid: first.watch.uid,
      record: (rows, aliases) => (book.state.rebalance?.pending ? reb : first)?.watch.record(rows, aliases),
      openOrdersDone() { each(r => r.watch.openOrdersDone()); },
      capture(data, trade) { each(r => r.watch.capture(data, trade)); },
    };
    return { watch, finish() { each(r => r.finish()); }, historyDone() { each(r => r.historyDone()); } };
  }

  routerObservers.set(book, { capture: veto });
  function observers() {
    const { binding, bindingVersion } = book.state;
    if (!binding) return [];
    return peers().flatMap(peer => {
      const s = peer.state;
      if (peer === book || s.binding?.uid !== binding.uid || s.bindingVersion !== bindingVersion ||
          (!s.job?.genericRepair && !s.inBatch)) return [];
      const observer = routerObservers.get(peer);
      return observer ? [observer] : [];
    });
  }

  // 已返回的分页和别组推送只核反证，不占用分页期间的普通委托读取槽。
  function routerVeto(data: unknown, trade: boolean, page = false) {
    let failure: unknown;
    for (const observer of page ? [routerObservers.get(book)!, ...observers()] : observers()) {
      try { observer.capture(data, trade); } catch (error) { failure = error; }
    }
    if (failure) throw failure;
  }

  async function settle<T>(text: string, commit: () => T): Promise<T> {
    const { job, binding, bindingVersion, rebalance } = book.state;
    const slot = rebalance?.pending?.intent.text === text ? 'rebalance' : job?.ioc?.text === text ? 'ioc' : 'pending';
    const batch = slot === 'pending' && job?.genericRepair?.first &&
      isGenericChildOrder(text, job.genericRepair.batch) ? job.genericRepair.batch : undefined;
    const current = () => binding && book.state.binding?.uid === binding.uid && intentFor(book, slot)?.text === text
      && (!batch || (book.state.bindingVersion === bindingVersion && book.state.job?.genericRepair?.batch === batch))
      && (slot === 'rebalance' || (job && book.state.job?.id === job.id));
    if (closing || !current()) throw conflict('未决原号已变化，请重新核对');
    closing = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const pending = [...active].filter(([, read]) => slot === 'rebalance'
        ? read.slot === 'rebalance' && read.uid === binding?.uid
        : read.jobId === job?.id).map(([wait]) => wait);
      if (batch) pending.push(...routerReads(book));
      if (pending.length) await Promise.race([
        Promise.all(pending),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(conflict('私有读取尚未结束，保留未决委托')), 6000);
        }),
      ]);
      if (book.blocked || evidence(book, slot)?.pendingReads || !current() || (batch && routerReads(book).length)) {
        throw conflict('未决委托或账本已变化，请重新核对');
      }
      return commit();
    } finally {
      clearTimeout(timer);
      closing = false;
    }
  }
  async function settleJob<T>(jobId: string, commit: () => T, historyFailures?: number): Promise<T> {
    const { job } = book.state;
    if (closing || !job || job.id !== jobId) throw conflict('任务已变化，请刷新');
    closing = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const pending = [...active].filter(([, read]) => read.jobId === jobId).map(([wait]) => wait);
      pending.push(...routerReads(book));
      if (historyFailures !== undefined) pending.push(...book.historyPages.pending);
      if (pending.length) await Promise.race([
        Promise.all(pending),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(conflict('私有读取尚未结束，保留未决委托')), 6000);
        }),
      ]);
      if (book.blocked || book.evidence.pendingReads || book.iocEvidence?.pendingReads || book.state.job?.id !== jobId ||
          (historyFailures !== undefined && (book.historyPages.pending.size || book.historyPages.failures !== historyFailures)) ||
          routerReads(book).length) {
        throw conflict('未决委托或账本已变化，请重新核对');
      }
      return commit();
    } finally {
      clearTimeout(timer);
      closing = false;
    }
  }
  return { begin, settle, settleJob, routerVeto };
}

// 只处理订单时钟比末笔成交早 1 毫秒的交叉回报。逐笔全量重算，仅佐证原号，不产生第二份入账量。
function partialCancelMatchesTrades(book: Book, order: Order, current: PendingEvidence) {
  const { binding, pendingAt } = book.state;
  if (!binding || !pendingAt || !confirmedPartialCancel(order, binding.uid) || !order.terminal ||
      order.status !== 'CANCELLED' || !order.average || order.at < pendingAt - 1000 ||
      order.at + 1 !== current.pendingUpdate || current.pendingNonTradeUpdate !== order.at ||
      current.pendingOrderUpdate !== order.at || current.pendingOrderAvg !== order.average ||
      current.pendingOrderFill !== order.filled || current.pendingFill !== order.filled ||
      current.pendingConflict || current.pendingIdentityConflict || current.pendingPartialUnsafe ||
      current.pendingReads || hasPrivateRead(book)) return false;
  const reports = current.pendingPartialAmounts ?? {};
  if (!Object.hasOwn(reports, order.filled)) return false;
  const earliest = pendingAt - 1000;
  let latest = 0, qty = new Exact(0), amount = new Exact(0);
  let checked = 0, previousAt = 0;
  // 一组同毫秒逐笔没有可靠先后，只有整组之前和之后的累计量可验证。不可按到达顺序拆组。
  function checkPrefix(nextAt: number) {
    const key = qty.toFixed();
    if (!Object.hasOwn(reports, key)) return true;
    const report = reports[key];
    const earliestReport = key === order.filled ? latest - 1 : latest;
    if (!timedReport(report) || report.amount !== amount.toFixed() || report.firstAt < earliest ||
        report.firstAt < earliestReport || report.lastAt > nextAt || report.lastAt > order.at ||
        report.firstAt <= previousAt) return false;
    previousAt = report.lastAt;
    checked++;
    return true;
  }
  const trades = Object.entries(current.pendingTrades).sort(([, a], [, b]) => (a.at ?? 0) - (b.at ?? 0));
  for (const [id, trade] of trades) {
    if (trade.verifiedTrade !== true || typeof trade.tradeId !== 'string' || !/^[1-9]\d{0,39}$/.test(trade.tradeId) || id !== 'trade-' + trade.tradeId ||
        trade.orderId !== order.id || !trade.at || !Number.isSafeInteger(trade.at) || trade.at < earliest ||
        typeof trade.filled !== 'string' || typeof trade.tradePrice !== 'string' ||
        !/^\d{1,30}(?:\.\d{1,36})?$/.test(trade.filled) || !/^\d{1,30}(?:\.\d{1,36})?$/.test(trade.tradePrice) ||
        trade.partialUnsafe || trade.conflict || trade.identityConflict) return false;
    if (trade.at !== latest && !checkPrefix(trade.at)) return false;
    const size = new Exact(trade.filled), price = new Exact(trade.tradePrice);
    if (!size.gt(0) || !price.gt(0) || (order.side === 'BUY' ? price.gt(order.price) : price.lt(order.price))) return false;
    latest = trade.at;
    qty = qty.plus(size);
    amount = amount.plus(size.times(price));
  }
  return latest === current.pendingUpdate && checkPrefix(latest) && checked === Object.keys(reports).length &&
    qty.eq(order.filled) && amount.eq(qty.times(order.average)) &&
    (order.executedAmount === undefined || amount.eq(order.executedAmount));
}

export function validateReport(book: Book, order: Order, slot: 'pending' | 'ioc' = 'pending', opts?: { allowConflict?: boolean; cancelLaggingOpen?: boolean; deferOlderOpen?: boolean }) {
  const current = evidence(book, slot), intent = book.state.job?.[slot];
  const allowConflict = Boolean(opts?.allowConflict);
  const market = isMarketOrder(intent);
  const priceOk = !intent ? false : market
    ? intent.price === '' && (order.price === '' || (/^\d{1,30}(?:\.\d{1,36})?$/.test(order.price) && new D(order.price).gte(0)))
    : order.price !== '' && intent.price !== '' && new D(order.price).eq(intent.price);
  const fullFilled = order.status === 'FILLED' && Boolean(intent) && new D(order.filled).eq(intent!.qty);
  const timeOk = Boolean(current) && Number.isSafeInteger(order.at) && (
    order.at >= current!.pendingUpdate ||
    (fullFilled && (allowConflict || current!.pendingUpdate - order.at <= FULL_FILL_TIME_SKEW_MS))
  );
  const avgConflict = Boolean(
    current?.pendingOrderUpdate && order.at === current.pendingOrderUpdate &&
    new D(order.filled).eq(current.pendingOrderFill ?? '0') &&
    current.pendingOrderAvg != null && order.average !== null && !new D(order.average).eq(current.pendingOrderAvg),
  );
  const orderRegressed = Boolean(current?.pendingOrderRegressed || (current?.pendingOrderUpdate && Number.isSafeInteger(order.at) && (
    (order.at > current.pendingOrderUpdate && new D(order.filled).lt(current.pendingOrderFill ?? '0')) ||
    (order.at < current.pendingOrderUpdate && new D(order.filled).gt(current.pendingOrderFill ?? '0')) ||
    avgConflict
  )));
  // 只有正在撤余或轮询追赶的非终态可落后于逐笔下限。该回报不记账且不得与已见委托进度倒挂，终态仍做完整校验。
  const lagging = Boolean(opts?.cancelLaggingOpen && !order.terminal && current?.pendingPositive &&
    !orderRegressed && Number.isSafeInteger(order.at) && new D(order.filled).gte(0));
  const mismatch = (detail: string): never => {
    throw conflict('委托身份、数量或回执与本地记录不符，请人工核对（' + detail + '）');
  };
  if (!intent || !current || book.blocked) return mismatch('缺少意图、证据或账本不可用');
  if (!allowConflict && current.pendingConflict) return mismatch('已记录证据冲突');
  if (order.terminal && current.pendingHedgeTerminal && inconsistentTerminal(current.pendingHedgeTerminal, order)) {
    return mismatch('终态不一致');
  }
  if (!allowConflict && !order.terminal && orderRegressed) return mismatch('委托进度倒退或均价冲突');
  if (order.text !== intent.text || current.pendingId !== order.id) return mismatch('原号或委托编号不一致');
  if (order.venue !== intent.venue || intentSymbol(order) !== intentSymbol(intent)) return mismatch('场所或合约不一致');
  if ((order.orderType ?? 'LIMIT') !== (intent.orderType ?? 'LIMIT') || (order.tif ?? 'FOK') !== (intent.tif ?? 'FOK')
    || order.side !== intent.side || order.reduceOnly !== intent.reduceOnly) return mismatch('委托类型、时效、方向或只减标记不一致');
  if (!new D(order.qty).eq(intent.qty) || !priceOk) return mismatch('委托量或限价不一致');
  if (new D(order.filled).gt(intent.qty)) return mismatch('成交超过委托量');
  if (!lagging && (!new D(order.filled).gte(current.pendingFill)
    || (current.pendingPositive && !new D(order.filled).gt(0)))) return mismatch('低于已知成交下限');
  if (!lagging && !timeOk && !(slot === 'pending' && !allowConflict && !orderRegressed &&
      partialCancelMatchesTrades(book, order, current))) {
    // 仅允许轮询者丢弃一帧同号、字段一致的较旧零成活单，不能用于结算或授权重挂。
    if (opts?.deferOlderOpen && !order.terminal && (order.status === 'NEW' || order.status === 'OPEN')
      && !current.pendingPositive && order.filled === '0' && order.average === null && Number.isSafeInteger(order.at)
      && current.pendingUpdate > order.at && current.pendingUpdate - order.at <= 1000) return 'reread' as const;
    return mismatch('回执时间早于已见证据或时间无效');
  }
  if (!allowConflict && order.terminal && order.filled === '0' && order.rejectionReason === MISSING_REASON) {
    const hint = rejectHints.get(book)?.[slot];
    if (hint?.note && hint.binding === book.state.bindingVersion && hint.job === book.state.job?.id &&
        hint.id === order.id && hint.text === order.text && hint.at === order.at && hint.status === order.status) {
      order.rejectionReason = hint.note;
    }
  }
}
