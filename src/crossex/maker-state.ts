import { makerBase, pushedOrder } from './client.ts';
import { capturePush, validateReport, watchEvidence } from './evidence.ts';
import { D } from './guards.ts';
import { conflict, venues, type Book } from './ledger.ts';
import type { PrivatePush } from './private-stream.ts';
import type { Account, CrossExClient, Intent, Order, Venue } from './types.ts';

type Open = NonNullable<CrossExClient['openMaker']>;
export type MakerLink = Awaited<ReturnType<Open>> & {
  job: string; binding: string; version: number;
  notify?: PrivatePush;
  lost?: () => void;
  close(): void;
};

export async function connectMaker(open: Open, job: string, binding: string): Promise<MakerLink> {
  let link: MakerLink | undefined;
  const { ws, prices } = await open((channel, row, at) => {
    if (!link) return; // Initial REST snapshot starts after subscription confirmation.
    if (link.notify) link.notify(channel, row, at);
    else link.version++;
  }, () => { link?.prices.close(); link?.lost?.(); });
  link = { ws, prices, job, binding, version: 0, close() { ws.close(); prices.close(); } };
  return link;
}

type Row = Record<string, unknown>;
type Slot = 'pending' | 'ioc';
type Position = { at: number; qty: string; max: string; id: string; created: string };
type Margin = { at: number; available: string; equity: string; initialMargin: string; maintenanceMargin: string };
function decimal(x: unknown) {
  if (typeof x !== 'string' || !/^-?\d{1,30}(?:\.\d{1,36})?$/.test(x)) throw new Error();
  return new D(x);
}
function stamp(x: unknown) {
  if (typeof x !== 'string' || !/^\d{13}$/.test(x)) throw new Error();
  return Number(x);
}

// Only a reconciled single-asset account can tighten the REST margin budget
// locally. A coin's available balance cannot create new account buying power.
function margin(row: Row, at: number, base: Account): Margin {
  if (row.exchange_type !== 'CROSSEX' || row.coin !== 'USDT' || !decimal(row.price).eq(1) ||
      ![row.borrowing_initial_margin, row.borrowing_maintenance_margin, row.liability].every(x => decimal(x).isZero())) throw new Error();
  const equity = decimal(row.equity), im = decimal(row.futures_initial_margin), mm = decimal(row.futures_maintenance_margin);
  if (im.lt(0) || mm.lt(0) || equity.lt(im) || equity.lte(mm)) throw new Error();
  const available = D.min(decimal(row.available_balance), equity.minus(im), new D(base.available)
    .minus(D.max(0, im.minus(base.initialMargin))).minus(D.max(0, new D(base.equity).minus(equity))));
  return { at, available: available.toFixed(), equity: equity.toFixed(), initialMargin: im.toFixed(), maintenanceMargin: mm.toFixed() };
}

export function makerState(link: MakerLink, book: Book, base: Account, maker: Intent, signal: () => void, lost: () => void) {
  const plan = book.state.job!.plan, initial = base;
  let meta = makerBase(base);
  const positions = new Map<Venue, Position>();
  const reports = new Map<string, { order: Order; trades: number }>();
  const waiters = new Set<() => void>();
  let funds: Margin | undefined, disabled = false, external = false, revision = 0;
  let gateAt = 0, shortAt = 0;
  const fresh = (t: number) => Number.isSafeInteger(t) && t >= base.at - 1000 && t <= Date.now() + 1000 && Date.now() - t < 6000;
  const available = () => link.ws.alive && !disabled;
  function invalidate() {
    disabled = true;
    reports.clear();
  }
  function position(row: Row) {
    const venue = venues.find(v => row.symbol === v + '_FUTURE_KORU_USDT');
    if (!venue || row.margin_mode !== 'CROSS' || row.position_side !== 'NONE' ||
        (row.position_mode != null && row.position_mode !== 'SINGLE') ||
        (row.exchange_type != null && row.exchange_type !== venue) || (row.business_type != null && row.business_type !== 'FUTURE') ||
        !decimal(row.isolated_margin).isZero() || !decimal(row.leverage).eq(base.leverage[venue]) ||
        typeof row.position_id !== 'string' || !/^[1-9]\d{0,39}$/.test(row.position_id)) throw new Error();
    const at = stamp(row.update_time), created = String(stamp(row.create_time)), qty = decimal(row.position_qty);
    const prior = positions.get(venue), id = row.position_id, max = decimal(row.max_leverage);
    if (!fresh(at) || at < (prior?.at ?? 0) || !max.gt(0) || (qty.isZero() && !decimal(row.position_value).isZero())) throw new Error();
    const identity = meta?.positions[venue];
    if ((prior && (prior.id !== id || prior.created !== created)) || (identity && (identity[0] !== id || identity[1] !== created)) ||
        (!identity && !new D(base.positions[venue]).isZero())) throw new Error();
    const direction = venue === 'GATE' ? 1 : -1;
    const changed = qty.minus(initial.positions[venue]).times(direction * (maker.reduceOnly ? -1 : 1));
    if (qty.times(direction).lt(0) || changed.lt(0) || changed.gt(maker.qty) ||
        (venue !== 'GATE' && venue !== plan.short && !qty.isZero()) ||
        (prior && qty.minus(prior.qty).times(direction * (maker.reduceOnly ? -1 : 1)).lt(0))) throw new Error();
    positions.set(venue, { at, qty: qty.toFixed(), max: max.toFixed(), id, created });
  }
  const count = (slot: Slot) => Object.keys((slot === 'pending' ? book.evidence : book.iocEvidence)?.pendingTrades ?? {}).length;
  function orderEvent(row: Row, trade: boolean) {
    capturePush(book, row, trade);
    const slot = (['pending', 'ioc'] as const).find(slot => {
      const watch = watchEvidence(book, slot);
      return watch && (row.text === watch.intent.text || row.client_order_id === watch.intent.text ||
        (watch.orderId && watch.orderId === row.order_id));
    });
    if (!slot) {
      // A delayed duplicate of a settled fill is harmless. Unknown orders or
      // trades cannot participate in a fast account snapshot.
      const known = book.state.job?.lastOrders.find(o => o.id === row.order_id && o.text === row.text);
      if (known && row.symbol === known.venue + '_FUTURE_KORU_USDT' && row.side === known.side &&
          (trade ? stamp(row.create_time) <= known.at :
            stamp(row.update_time) <= known.at && decimal(row.executed_qty).lte(known.filled))) return;
      external = true;
      throw new Error();
    }
    const watch = watchEvidence(book, slot)!;
    if (trade) return;
    const order = pushedOrder(row, watch);
    if (!fresh(order.at)) throw new Error();
    validateReport(book, order, slot);
    const prior = reports.get(order.text)?.order;
    if (prior?.terminal && (prior.status !== order.status || prior.filled !== order.filled || prior.average !== order.average)) {
      watch.record([{ conflict: true }]);
      throw new Error();
    }
    const covered = reports.get(order.text)?.trades;
    const duplicate = prior && prior.filled === order.filled && prior.at === order.at;
    reports.set(order.text, { order, trades: duplicate && covered !== undefined ? covered : count(slot) });
  }
  function wake() {
    revision++;
    for (const waiter of [...waiters]) waiter();
    signal();
  }
  link.lost = () => { invalidate(); wake(); lost(); };
  link.notify = (channel, row, time) => {
    try {
      if (channel === 'position') position(row);
      else if (channel === 'asset') {
        if (!fresh(time) || time < (funds?.at ?? 0)) throw new Error();
        funds = margin(row, time, base);
      } else orderEvent(row, channel === 'usertrades');
    } catch {
      invalidate();
      if (external || book.blocked) lost();
    }
    wake();
  };

  function report(slot: Slot) {
    if (!available()) return;
    const intent = book.state.job?.[slot];
    const current = intent && reports.get(intent.text);
    if (!current || !fresh(current.order.at) || (slot === 'ioc' && !current.order.terminal)) return;
    // A new transaction ID can represent the missing tail even if its quantity
    // is smaller than the cumulative total. An older report cannot consume it.
    if (current.trades !== count(slot) && current.order.filled !== current.order.qty) return;
    try { validateReport(book, current.order, slot); return current.order; }
    catch { return; }
  }
  function account(): Account | undefined {
    if (!available() || !gateAt || Date.now() - base.at >= 6000 || base.at > Date.now()) return;
    const a = { ...base, positions: { ...base.positions }, positionMaxLeverage: { ...base.positionMaxLeverage } };
    for (const venue of venues) {
      const at = venue === 'GATE' ? gateAt : venue === plan.short ? shortAt : 0;
      const p = positions.get(venue);
      if (at && (!p || p.at < at)) return;
      if (p) {
        if (!fresh(p.at)) return;
        a.positions[venue] = p.qty;
        a.positionMaxLeverage[venue] = D.min(p.max, base.positionMaxLeverage?.[venue] ?? p.max).toFixed();
        if (new D(p.max).lt(a.leverage[venue])) a.openBlocked = '推送的实时杠杆上限不足';
      }
      if (!new D(a.positions[venue]).eq(book.state.owned[venue])) return;
    }
    if (!maker.reduceOnly) {
      if (!meta?.singleUsdt || !funds || !fresh(funds.at) || funds.at < Math.max(gateAt, shortAt) ||
          base.positionMaxLeverage?.[plan.short] === null) return;
      Object.assign(a, funds, { at: base.at });
    }
    return a;
  }
  async function wait<T>(read: () => T | undefined, ms: number, superseded?: () => boolean) {
    const now = read();
    if (now || !available() || !ms || superseded?.()) return now;
    return new Promise<T | undefined>(resolve => {
      const timer = setTimeout(() => finish(), ms);
      const finish = (result?: T) => { clearTimeout(timer); waiters.delete(check); resolve(result); };
      const check = () => {
        const value = read();
        if (value || !available() || superseded?.()) finish(value);
      };
      waiters.add(check);
    });
  }
  return {
    report, account, invalidate, available,
    gatePosition: () => available() ? positions.get('GATE')?.qty : undefined,
    get revision() { return revision; },
    // Never let an in-flight poll extend the lease of an older account.
    refresh(a: Account, before: number) {
      if (before !== revision || !available() || a.at <= base.at || a.uid !== base.uid ||
          venues.some(v => !new D(a.positions[v]).eq(book.state.owned[v]))) return;
      meta = makerBase(a);
      base = { ...a, openOrders: [] };
      funds = undefined;
      revision++;
    },
    guard() { if (external) throw conflict('专户存在其他委托或成交，请核对归属'); },
    waitReport: (slot: Slot, ms: number) => wait(() => report(slot), ms),
    waitAccount: (changed: () => boolean) => wait(account, 65, changed),
    credit(order: Order) {
      if (!new D(order.filled).gt(0)) return;
      if (order.venue === 'GATE') gateAt = order.at;
      else { shortAt = order.at; reports.delete(order.text); }
    },
    close() { link.notify = undefined; link.lost = undefined; invalidate(); },
  };
}
