import { D } from './guards.ts';
import { conflict, type Book, type PendingEvidence } from './ledger.ts';
import type { EvidenceWatch, Observation, Order, Trade } from './types.ts';

// One intent owns this set. New information may only raise either bound or veto settlement.
// Never add the cumulative order report to the per-trade total.
function merge(book: Book, rows: readonly Observation[]) {
  if (!rows.length) return;
  const old = book.evidence;
  const limit = new D(book.state.job!.pending!.qty);
  const ids = new Set(rows.flatMap(row => row.orderId ?? []));
  const pendingId = old.pendingId ?? (ids.size === 1 ? [...ids][0] : null);
  const trades = { ...old.pendingTrades };
  let latest = old.pendingUpdate, floor = new D(old.pendingFill);
  let positive = old.pendingPositive, disputed = old.pendingConflict, changed = false;
  // Two plausible exchange IDs in the first window cannot be resolved by picking
  // whichever one later returns a cancellation. Neither can supply a trusted size.
  const ambiguous = !old.pendingId && ids.size > 1;
  if (ambiguous) disputed = true;
  for (const row of rows) {
    if (old.pendingId && row.orderId && row.orderId !== old.pendingId) continue;
    if (row.positive || (row.filled && new D(row.filled).gt(0))) positive = true;
    if (ambiguous) continue;
    if (row.at && Number.isSafeInteger(row.at)) latest = Math.max(latest, row.at);
    if (row.filled && new D(row.filled).gt(limit)) {
      disputed = true;
      continue;
    }
    if (!row.tradeId) {
      if (row.filled) floor = D.max(floor, row.filled);
      continue;
    }
    const key = 'trade-' + row.tradeId;
    const prior = trades[key];
    if (prior && (['orderId', 'at', 'filled', 'tradePrice'] as const).some(field =>
      prior[field] !== undefined && row[field] !== undefined && prior[field] !== row[field])) {
      disputed = true;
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
    if (total.gt(limit)) disputed = true;
    else floor = D.max(floor, total);
  }
  const next: PendingEvidence = {
    pendingId, pendingFill: floor.toFixed(), pendingUpdate: latest, pendingPositive: positive,
    pendingConflict: disputed, pendingTrades: trades, orderEvidence: true,
  };
  if (changed || !old.orderEvidence || pendingId !== old.pendingId || latest !== old.pendingUpdate ||
      positive !== old.pendingPositive || disputed !== old.pendingConflict || !floor.eq(old.pendingFill)) {
    book.saveEvidence(next);
  }
}

// A same-UID key rotation during the read does not erase execution evidence. Ignore
// responses for a retired intent, another account, or a job that has already settled.
export function watchEvidence(book: Book): EvidenceWatch | undefined {
  const { binding, job } = book.state;
  const intent = job?.pending;
  if (!binding || !intent) return;
  return {
    uid: binding.uid, intent,
    get orderId() { return book.evidence.pendingId; },
    record(rows) {
      const s = book.state;
      if (s.binding?.uid === binding.uid && s.job?.id === job.id && s.job.pending?.text === intent.text) {
        merge(book, rows);
      }
    },
  };
}

// Also accept normalized rows from adapters. This never authorizes a fill. Only a
// validated lookup of the pending order can move its quantity into owned positions.
export function rememberEvidence(watch: EvidenceWatch | undefined, orders: readonly Order[], trades: readonly Trade[] = []) {
  if (!watch) return;
  const { intent, orderId } = watch;
  const seen: Observation[] = [];
  for (const o of orders) {
    if (o.text !== intent.text && o.id !== orderId) continue;
    seen.push((o.text && o.text !== intent.text) || (orderId && o.id !== orderId) ||
      o.venue !== intent.venue || o.side !== intent.side || o.reduceOnly !== intent.reduceOnly ||
      !new D(o.qty).eq(intent.qty) || !new D(o.price).eq(intent.price)
      ? {} : { orderId: o.id, filled: o.filled, at: o.at });
  }
  for (const t of trades) {
    if (t.text !== intent.text && t.orderId !== orderId) continue;
    seen.push((t.text && t.text !== intent.text) || (orderId && t.orderId && t.orderId !== orderId) ||
      t.venue !== intent.venue || t.side !== intent.side || new D(t.qty).gt(intent.qty) ||
      (t.side === 'BUY' ? new D(t.price).gt(intent.price) : new D(t.price).lt(intent.price))
      ? {} : { ...(t.orderId && { orderId: t.orderId }), tradeId: t.id, filled: t.qty, at: t.at, tradePrice: t.price });
  }
  if (seen.length) watch.record(seen);
}

export function validateReport(book: Book, order: Order) {
  const current = book.state, intent = current.job?.pending;
  if (!intent || book.blocked || current.pendingConflict || order.text !== intent.text || order.venue !== intent.venue
    || order.side !== intent.side || order.reduceOnly !== intent.reduceOnly
    || !new D(order.qty).eq(intent.qty) || !new D(order.price).eq(intent.price)
    || !new D(order.filled).gte(current.pendingFill) || new D(order.filled).gt(intent.qty)
    || (current.pendingPositive && !new D(order.filled).gt(0))
    || !Number.isSafeInteger(order.at) || order.at < current.pendingUpdate || current.pendingId !== order.id) {
    throw conflict('委托身份、数量或回执与本地记录不符，请人工核对');
  }
}
