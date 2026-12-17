import { alreadyCaptured, classify, evidenceRows, type EvidenceRow } from './client.ts';
import { D } from './guards.ts';
import { conflict, type Book, type PendingEvidence } from './ledger.ts';
import type { EvidenceWatch, Observation, Order, ReadBatch, ReadWatch, Trade } from './types.ts';

type Slot = 'pending' | 'ioc';
type ActiveRead = { jobId: string; slot: Slot; aliases(orderId: string): Observation[] };
const evidence = (book: Book, slot: Slot) => slot === 'ioc' ? book.iocEvidence : book.evidence;
const inFlight = new WeakMap<Book, Map<Promise<void>, ActiveRead>>();

// One intent owns this set. New information may only raise either bound or veto settlement.
// Never add the cumulative order report to the per-trade total.
function merge(book: Book, slot: Slot, rows: readonly Observation[], readDelta = 0, aliases: Observation[] = []) {
  if (!rows.length && !readDelta && !aliases.length) return;
  const old = evidence(book, slot)!;
  const limit = new D(book.state.job![slot]!.qty);
  const ids = new Set(rows.flatMap(row => row.orderId ?? []));
  const pendingId = old.pendingId ?? (ids.size === 1 ? [...ids][0] : null);
  const buffered = [...old.pendingAliases ?? [], ...aliases];
  // A POST, lookup or another read can first identify rows that arrived without
  // a text. Commit their bounds with the ID, before any sibling needs to finish.
  if (!old.pendingId && pendingId) {
    const extra = [...(inFlight.get(book)?.values() ?? [])].flatMap(read => read.slot === slot ? read.aliases(pendingId) : []);
    rows = [...rows, ...extra, ...buffered.filter(row => row.orderId === pendingId)];
  }
  const trades = { ...old.pendingTrades };
  let latest = old.pendingUpdate, floor = new D(old.pendingFill);
  let positive = old.pendingPositive, disputed = old.pendingConflict, changed = false;
  if (buffered.length > 64) disputed = true;
  // Two plausible exchange IDs in the first window cannot be resolved by picking
  // whichever one later returns a cancellation. Neither can supply a trusted size.
  const ambiguous = !old.pendingId && ids.size > 1;
  const identityConflict = Boolean(old.pendingIdentityConflict || ambiguous ||
    rows.some(row => row.identityConflict || (old.pendingId && row.orderId && row.orderId !== old.pendingId)));
  if (identityConflict) disputed = true;
  for (const row of rows) {
    if (old.pendingId && row.orderId && row.orderId !== old.pendingId) {
      disputed = true;
      if (row.positive || (row.filled && new D(row.filled).gt(0))) positive = true;
      continue;
    }
    if (row.conflict) disputed = true;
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
    pendingConflict: disputed, pendingIdentityConflict: identityConflict, pendingTrades: trades,
    pendingAliases: pendingId ? [] : buffered.slice(0, 64),
    orderEvidence: old.orderEvidence || rows.length > 0 || disputed,
    pendingReads: (old.pendingReads ?? 0) + readDelta,
  };
  if (aliases.length || readDelta || changed || !old.orderEvidence || (identityConflict && !old.pendingIdentityConflict) ||
      pendingId !== old.pendingId || latest !== old.pendingUpdate ||
      positive !== old.pendingPositive || disputed !== old.pendingConflict || !floor.eq(old.pendingFill)) {
    book.saveEvidence(next, slot === 'ioc');
  }
}

// A push can beat the POST acknowledgment. Hold only normalized, same-symbol facts
// until a trusted response binds the ID. No raw socket payloads enter the ledger.
export function capturePush(book: Book, data: unknown, trade: boolean) {
  const rows = evidenceRows(data, trade);
  for (const slot of ['pending', 'ioc'] as const) {
    const watch = watchEvidence(book, slot);
    if (!watch) continue;
    const { seen } = classify(watch, rows);
    const aliases: Observation[] = [];
    if (!watch.orderId) for (const line of rows) {
      const { row } = line;
      if (row.user_id !== watch.uid || row.symbol !== watch.intent.venue + '_FUTURE_KORU_USDT' ||
          row.text === watch.intent.text || row.client_order_id === watch.intent.text ||
          typeof row.order_id !== 'string' || !/^[1-9]\d{0,39}$/.test(row.order_id)) continue;
      const orderId = row.order_id;
      for (const fact of classify({ ...watch, orderId }, [line]).seen) aliases.push({ ...fact, orderId });
    }
    merge(book, slot, seen, 0, aliases);
  }
}

// A same-UID key rotation during the read does not erase execution evidence. Ignore
// responses for a retired intent, another account, or a job that has already settled.
export function watchEvidence(book: Book, slot: Slot = 'pending'): EvidenceWatch | undefined {
  const { binding, job } = book.state;
  const intent = job?.[slot];
  if (!binding || !intent) return;
  return {
    uid: binding.uid, intent,
    get orderId() { return evidence(book, slot)?.pendingId ?? null; },
    record(rows) {
      const s = book.state;
      if (s.binding?.uid === binding.uid && s.job?.id === job.id && s.job[slot]?.text === intent.text) {
        merge(book, slot, rows);
      }
    },
  };
}

// Project adapters' parsed rows onto the same fields as raw Gate responses. Never
// authorize a fill here: only an exact, validated terminal lookup can settle one.
export function rememberEvidence(watch: ReadWatch | undefined, orders: readonly Order[], trades: readonly Trade[] = []) {
  if (!watch) return;
  const rows = (alreadyCaptured(watch, orders) ? [] : orders).map(o => ({
    text: o.text, order_id: o.id, side: o.side, exchange_type: o.venue, reduce_only: String(o.reduceOnly), time_in_force: o.tif,
    qty: o.qty, price: o.price, executed_qty: o.filled, executed_avg_price: o.average, update_time: String(o.at),
  }));
  const fills = (alreadyCaptured(watch, trades) ? [] : trades).map(t => ({
    text: t.text, order_id: t.orderId, side: t.side, exchange_type: t.venue,
    transaction_id: t.id, qty: t.qty, price: t.price, create_time: String(t.at),
  }));
  if ('capture' in watch) {
    watch.capture(rows, false);
    watch.capture(fills, true);
  } else {
    const { seen } = classify(watch, [...evidenceRows(rows, false), ...evidenceRows(fills, true)]);
    if (seen.length) watch.record(seen);
  }
}

// One registration spans only the parallel private calls, never public prices or
// a recursive state refresh. Rows without a text are kept only for this read.
export function privateReads(book: Book) {
  const active = inFlight.get(book) ?? new Map<Promise<void>, ActiveRead>();
  inFlight.set(book, active);
  let closing = false;

  function beginSlot(slot: Slot) {
    if (closing) throw conflict('委托结清核对中，请稍后刷新账户');
    const { binding, job } = book.state;
    if (!binding || !job) return;
    const uid = binding.uid, jobId = job.id;
    const initialId = evidence(book, slot)?.pendingId ?? null;
    let text = job[slot]?.text;
    const lines: EvidenceRow[] = [];
    let done!: () => void;
    const wait = new Promise<void>(resolve => { done = resolve; });
    function current() {
      const live = book.state;
      if (live.binding?.uid !== uid || live.job?.id !== jobId || !live.job[slot]) return;
      text ??= live.job[slot].text;
      return live.job[slot].text === text ? watchEvidence(book, slot) : undefined;
    }
    active.set(wait, {
      jobId, slot,
      aliases(orderId) {
        if (initialId || !lines.length) return [];
        const target = current();
        if (!target) return [];
        // Reclassify both directions of an ID/text collision before an ACK can
        // authorize cancellation, even if another page request is still running.
        const matches = target.intent.tif === 'RPI' || target.intent.tif === 'IOC' ? lines :
          lines.filter(({ row }) => row.order_id === orderId && !row.text && !row.client_order_id);
        return classify({ ...target, orderId }, matches).seen;
      },
    });
    let openDone = false, historyDone = false, marked = false;
    const watch: ReadBatch = {
      uid,
      record(rows) { current()?.record(rows); },
      openOrdersDone() { openDone = true; if (historyDone) finish(); },
      capture(data, trade) {
        if (!active.has(wait)) return;
        const target = current();
        if (!target) return;
        const rows = evidenceRows(data, trade);
        lines.push(...rows);
        // Persist the veto immediately even when a sibling request is still pending.
        // Bind an exchange ID only after examining all candidates together.
        const bound = target.intent.tif === 'RPI' || target.intent.tif === 'IOC' ? target.orderId : initialId;
        const { seen } = classify({ ...target, orderId: bound }, rows, undefined, target.orderId);
        if (!seen.length) return;
        if (initialId) return target.record(seen);
        // Until all aliases are resolved, persist one hold per overlapping read.
        // An interruption must not turn a partial batch into weaker evidence.
        const idConflict = new Set(seen.flatMap(row => row.orderId ?? [])).size > 1
          || Boolean(target.orderId && seen.some(row => row.orderId && row.orderId !== target.orderId));
        const add = !marked && seen.some(row => row.orderId || row.positive || row.at);
        marked ||= add;
        merge(book, slot, [{ positive: seen.some(row => row.positive), conflict: seen.some(row => row.conflict),
          identityConflict: idConflict || seen.some(row => row.identityConflict) }], add ? 1 : 0);
      },
    };
    function finish() {
      if (!active.delete(wait)) return;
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
    const first = beginSlot('pending');
    if (!first || book.state.job?.plan.mode !== 'rpi') return first;
    const second = beginSlot('ioc')!;
    const both = (fn: (read: typeof second) => void) => {
      try { fn(first); } finally { fn(second); }
    };
    const watch: ReadBatch = {
      uid: first.watch.uid,
      record: first.watch.record,
      openOrdersDone() { both(r => r.watch.openOrdersDone()); },
      capture(data, trade) { both(r => r.watch.capture(data, trade)); },
    };
    return { watch, finish() { both(r => r.finish()); }, historyDone() { both(r => r.historyDone()); } };
  }

  async function settle<T>(text: string, commit: () => T): Promise<T> {
    const { job } = book.state;
    const slot = job?.ioc?.text === text ? 'ioc' : 'pending';
    if (closing || !job || job[slot]?.text !== text) throw conflict('未决原号已变化，请重新核对');
    closing = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const pending = [...active].filter(([, read]) => read.jobId === job.id).map(([wait]) => wait);
      if (pending.length) await Promise.race([
        Promise.all(pending),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(conflict('私有读取尚未结束，保留未决委托')), 6000);
        }),
      ]);
      if (book.blocked || evidence(book, slot)?.pendingReads || book.state.job?.id !== job.id || book.state.job[slot]?.text !== text) {
        throw conflict('未决委托或账本已变化，请重新核对');
      }
      return commit();
    } finally {
      clearTimeout(timer);
      closing = false;
    }
  }
  return { begin, settle };
}

export function validateReport(book: Book, order: Order, slot: Slot = 'pending') {
  const current = evidence(book, slot), intent = book.state.job?.[slot];
  if (!intent || !current || book.blocked || current.pendingConflict || order.text !== intent.text || order.venue !== intent.venue
    || (order.tif ?? 'FOK') !== (intent.tif ?? 'FOK')
    || order.side !== intent.side || order.reduceOnly !== intent.reduceOnly
    || !new D(order.qty).eq(intent.qty) || !new D(order.price).eq(intent.price)
    || !new D(order.filled).gte(current.pendingFill) || new D(order.filled).gt(intent.qty)
    || (current.pendingPositive && !new D(order.filled).gt(0))
    || !Number.isSafeInteger(order.at) || order.at < current.pendingUpdate || current.pendingId !== order.id) {
    throw conflict('委托身份、数量或回执与本地记录不符，请人工核对');
  }
}
