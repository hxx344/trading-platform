import { randomBytes, randomUUID } from 'node:crypto';
import { OrderEvidence, OrderRejected } from './client.ts';
import { capturePush, rememberEvidence, validateReport, watchEvidence } from './evidence.ts';
import type { Runtime } from './execution.ts';
import { D, matched, requireCurrent, requireOwned } from './guards.ts';
import { conflict, emptyEvidence, venues, type Ledger } from './ledger.ts';
import { makerState } from './maker-state.ts';
import type { Market, Quote } from './market.ts';
import { checkHedge, checkMarketHedge, freshHedgeQuote, hedgeSize, makerHedgeLimit, marketHedgeDebit, marketHedgeSize, trackMaker, type Pricing } from './pricing.ts';
import {
  iocBatch, isMakerMode, isMakerTif, isMarketOrder, makerBatch, MAKER_DUST_MS, MAKER_MODES, MAKER_TTL_MS, usesMarketHedge,
  type Account, type Intent, type Job, type Order,
} from './types.ts';

type Slot = 'pending' | 'ioc';
export function matchesMaker(job: Job, intent: Intent) {
  const { mode, action } = job.plan;
  return isMakerMode(mode) && intent.venue === 'GATE' && makerBatch(intent.text, intent.tif)?.mode === mode &&
    intent.reduceOnly === (action === 'close') && intent.side === (action === 'close' ? 'SELL' : 'BUY');
}
export function requireIntent(job: Job, slot: Slot, intent: Intent, sending = false) {
  if (slot === 'pending') {
    if (!matchesMaker(job, intent)) throw conflict('挂单与计划模式或方向不符');
    return;
  }
  // Once the maker is terminal its last report replaces the live intent.
  const gate = job.pending ?? job.lastOrders.find(o => o.venue === 'GATE');
  const market = isMarketOrder(intent);
  const expectedMarket = usesMarketHedge(job.plan);
  const typeOk = expectedMarket
    ? (sending ? market : market || intent.orderType === undefined)
    : !market;
  if (!gate || !matchesMaker(job, gate) || !typeOk || intent.tif !== 'IOC' || intent.venue !== job.plan.short ||
      intent.side === gate.side || intent.reduceOnly !== gate.reduceOnly ||
      iocBatch(intent.text) !== makerBatch(gate.text, gate.tif)!.id) {
    throw conflict(market ? '市价对冲与原挂单批次或方向不符' : 'IOC 与原挂单批次或方向不符');
  }
}

export const makerGap = (s: Ledger) => {
  const plan = s.job!.plan;
  return new D(s.owned.GATE).plus(s.owned[plan.short]).times(plan.action === 'open' ? 1 : -1);
};
const gap = makerGap;

function clearIntent(s: Ledger, slot: Slot) {
  s.job![slot] = null;
  if (slot === 'pending') {
    Object.assign(s, emptyEvidence());
    s.pendingAt = null;
  } else delete s.iocEvidence;
}

// The intent and its independent evidence are durable before crossing the network boundary.
// Even an unknown POST is followed only by a lookup using the original ID.
async function send(rt: Runtime, slot: Slot, intent: Intent, guard: () => void) {
  const { book, reads, now } = rt;
  const api = rt.client(guard);
  guard();
  book.update(s => {
    const job = s.job!;
    requireIntent(job, slot, intent, true);
    job.updatedAt = now();
    if (slot === 'pending') {
      if (s.inBatch || job.pending || job.ioc) throw conflict('上批尚未核清');
      s.inBatch = true;
      job.makerFilled = '0';
      s.pendingAt = job.updatedAt;
      Object.assign(s, emptyEvidence());
      job.message = 'Gate ' + (intent.tif === 'POC' ? '普通 Maker' : 'RPI') + ' 挂单，按已成交股数对冲';
    } else {
      if (!s.inBatch || job.ioc || gap(s).lt(intent.qty)) throw conflict('对冲数量或原号已变化');
      s.iocEvidence = emptyEvidence();
      job.message = '核对 ' + intent.venue + (isMarketOrder(intent) ? ' 市价对冲' : ' IOC 对冲');
    }
    job[slot] = intent;
  });
  const watch = watchEvidence(book, slot)!;
  let id: string | undefined;
  try {
    id = await api.place(intent, watch, rt.link?.ws);
  } catch (error) {
    if (error instanceof OrderRejected) {
      await reads.settle(intent.text, () => {
        const e = slot === 'ioc' ? book.iocEvidence! : book.evidence;
        if (e.orderEvidence || e.pendingId) throw conflict('拒绝与委托证据冲突，请核对原号');
        book.update(s => {
          clearIntent(s, slot);
          if (slot === 'pending') s.inBatch = false;
        });
      });
      throw conflict(error.message);
    }
  }
  if (id) watch.record([{ orderId: id }]);
  return id;
}

function sameMaker(intent: Intent, order: Order, id: string | null) {
  return isMakerTif(intent.tif) && intent.venue === 'GATE' && order.tif === intent.tif && order.venue === 'GATE' &&
    order.id === id && order.text === intent.text && order.side === intent.side && order.reduceOnly === intent.reduceOnly &&
    new D(order.qty).eq(intent.qty) && new D(order.price).eq(intent.price);
}

export function applyMakerTerminalDraft(s: Ledger, slot: Slot, order: Order, at: number, message?: string) {
  const maker = slot === 'pending';
  const job = s.job!;
  const delta = new D(order.filled).minus(maker ? (job.makerFilled ?? '0') : '0');
  if (delta.lt(0) || (!maker && delta.gt(gap(s)))) throw conflict('成交回退或对冲量超出未配对数量');
  s.owned[order.venue] = new D(s.owned[order.venue]).plus(order.side === 'BUY' ? delta : delta.neg()).toFixed();
  job.updatedAt = at;
  if (maker) {
    job.makerFilled = order.filled;
    if (new D(order.filled).gt(0)) job.batches++;
  } else {
    job.done = new D(job.done).plus(delta).toFixed();
    job.message = message ?? (isMarketOrder(order) ? '市价对冲' : 'IOC') + ' 已核实，继续核对 Gate 成交';
  }
  job.lastOrders = [order, ...job.lastOrders].slice(0, 20);
  clearIntent(s, slot);
}

// Only exact, authenticated order reports authorize changes to owned quantities.
// A maker can credit several increments. Its final report credits only the remaining delta.
// Each IOC credits its terminal quantity once, never the requested amount.
function applyReport({ book, now, link }: Runtime, slot: Slot, order: Order) {
  validateReport(book, order, slot);
  const maker = slot === 'pending';
  const delta = new D(order.filled).minus(maker ? book.state.job!.makerFilled! : '0');
  if (delta.lt(0) || (!maker && delta.gt(gap(book.state)))) throw conflict('成交回退或对冲量超出未配对数量');
  if (!order.terminal && (!maker || delta.isZero())) return;
  if (order.terminal) link?.remember?.(order, (maker ? book.evidence : book.iocEvidence!).pendingTrades);
  book.update(s => {
    if (order.terminal) {
      applyMakerTerminalDraft(s, slot, order, now());
      return;
    }
    const job = s.job!;
    s.owned[order.venue] = new D(s.owned[order.venue]).plus(order.side === 'BUY' ? delta : delta.neg()).toFixed();
    job.updatedAt = now();
    job.makerFilled = order.filled;
  }, undefined, order.terminal ? order : undefined);
}

async function lookupOrder(rt: Runtime, slot: Slot) {
  const { book } = rt, watch = watchEvidence(book, slot)!;
  requireIntent(book.state.job!, slot, watch.intent);
  const order = await rt.client().lookup(watch.intent, watch.orderId, watch);
  if (!order) throw conflict('未查到原委托，禁止重发');
  rememberEvidence(watch, [order]);
  return order;
}

async function readOrder(rt: Runtime, slot: Slot, identified?: (order: Order) => void, fetched?: Order,
  cancelUnverified?: () => boolean, creditOnly = false) {
  const { book } = rt;
  const trades = () => Object.keys(book.evidence.pendingTrades).length;
  const before = slot === 'pending' ? trades() : 0;
  const order = fetched ?? await lookupOrder(rt, slot);
  if (slot === 'pending') {
    if (!sameMaker(book.state.job!.pending!, order, book.evidence.pendingId)) throw new OrderEvidence();
    // A crash during a read or conflicting fill amounts veto accounting. They do
    // not invalidate a unique live identity. Conflicting identities veto both.
    if (!book.evidence.pendingIdentityConflict) identified?.(order);
    // A complete Gate push can credit an increment while a private view is
    // being fetched. Keep the original intent until all readers settle.
    if (creditOnly && fetched && order.terminal && order.status === 'FILLED' && usesMarketHedge(book.state.job!.plan)) {
      const retained = { ...order, terminal: false };
      applyReport(rt, slot, retained);
      return retained;
    }
  }
  if (order.terminal) return rt.reads.settle(order.text, () => {
    // Credit a verified increment promptly, but retain the identity until a
    // lookup started after the DELETE reply and any concurrent trade IDs.
    const retain = slot === 'pending' && (cancelUnverified?.() || trades() > before);
    const report = retain ? { ...order, terminal: false } : order;
    applyReport(rt, slot, report);
    return report;
  });
  applyReport(rt, slot, order);
  return order;
}

interface DrainMark { floor: string; trades: number; settled: number }
interface LiveDrain {
  pushed?(): Order | undefined;
  cancel(id: string): void;
  inFlight(): Promise<void> | undefined;
  mark(): DrainMark;
  changed(mark: DrainMark): boolean;
  settled(): number;
  validate(order: Order): void;
  needsLookup(): boolean;
  wait(ms: number, mark: DrainMark): Promise<void>;
  onLive(tradeCount: number): Promise<void>;
}

// A successful DELETE only acknowledges the request. A terminal lookup and evidence fence
// are mandatory even if the account is flat. A fresh live report is required for a retry.
async function finishOrder(rt: Runtime, slot: Slot, cancelSent = false, live?: LiveDrain, first?: Order) {
  const job = rt.book.state.job!;
  requireIntent(job, slot, job[slot]!);
  let cancels = Number(cancelSent);
  const maxCancels = live ? 3 : 2;
  const lastAttempt = live ? 4 : 2;
  let previous: DrainMark | undefined, urgent = 0, retainedTerminal = false;
  for (let attempt = 0; ; attempt++) {
    const tail = attempt > lastAttempt;
    if (tail) {
      if (!live || !previous) break;
      // No more DELETEs. Allow two late-fill checks plus a separate check
      // after the last DELETE, even when it finished during a stale lookup.
      if (live.inFlight()) {
        if (urgent >= 2) await live.inFlight();
        else await live.wait(0, previous);
      }
      if (previous.settled === live.settled()) {
        if (urgent >= 2 || (!live.changed(previous) && (urgent || !live.needsLookup()))) break;
        urgent++;
      }
    } else if (attempt) {
      // A retained terminal needs only the outstanding evidence, never the
      // backoff used before retrying a live order.
      await (live ? live.wait(retainedTerminal ? 0 : 200 * attempt, previous!) : rt.pause(200 * attempt));
    }
    let active: Order | undefined;
    let confirmed = false;
    const mark = previous = live?.mark();
    const pushed = attempt === 0 && first ? first : live?.pushed?.();
    const cancelUnverified = () => !!live && (!!pushed || !!live.inFlight() || live.settled() !== mark!.settled);
    retainedTerminal = false;
    try {
      const order = await readOrder(rt, slot, o => {
        if (!o.terminal) active = o;
        live?.validate(o);
      }, pushed, cancelUnverified);
      if (order.terminal) return order;
      confirmed = true;
      retainedTerminal = slot === 'pending' && !active;
    } catch (error) {
      if (!live && attempt === lastAttempt && !active) throw error;
      if (!(error instanceof OrderEvidence) && !active && slot === 'pending' && !cancelSent && attempt === 0 && !rt.book.evidence.pendingIdentityConflict) {
        // A missing detail endpoint need not strand a live maker. Only a full private
        // open-order identity is sufficient for DELETE, never for credit or settlement.
        const watch = watchEvidence(rt.book)!;
        const snapshot = await rt.client().account(watch).catch(() => null);
        if (snapshot?.uid === watch.uid && snapshot.at <= rt.now() && rt.now() - snapshot.at < 6000) {
          rememberEvidence(watch, snapshot.openOrders);
          const found = snapshot.openOrders.filter(o => !o.terminal && sameMaker(watch.intent, o, watch.orderId));
          if (found.length === 1 && !rt.book.evidence.pendingIdentityConflict) active = found[0];
        }
      }
    }
    const shouldCancel = !tail && !cancelUnverified() && cancels < maxCancels && (!cancelSent || attempt > 0);
    if (active && shouldCancel) {
      if (live) live.cancel(active.id);
      else await rt.cancelMaker(rt.book.state.job!.pending!, active.id).catch(() => {});
      cancels++;
    }
    if (confirmed && live && !rt.stopping()) await live.onLive(mark!.trades);
    if (!live && attempt === lastAttempt && active && shouldCancel) {
      const last = await readOrder(rt, slot);
      if (last.terminal) return last;
    }
  }
  const marketHedge = slot === 'ioc' && isMarketOrder(rt.book.state.job?.ioc);
  throw conflict(slot === 'pending'
    ? 'Gate 撤单终态未确认，请立即到 CrossEx 核对余单'
    : marketHedge ? '市价对冲终态未确认，未再次对冲' : 'IOC 终态未确认，未再次对冲');
}

// Re-entry after restart, manual reconcile or a failed batch. Never submit a new order.
export async function recoverMaker(rt: Runtime) {
  try {
    if (rt.book.state.job?.pending) await finishOrder(rt, 'pending');
  } finally {
    if (rt.book.state.job?.ioc) await finishOrder(rt, 'ioc');
  }
}

async function liveAccount(rt: Runtime, maker: Intent, refresh?: (a: Account) => void): Promise<Account> {
  const { book } = rt;
  const watch = watchEvidence(book);
  const a = await rt.client().account(watch);
  if (a.uid !== book.state.binding?.uid) throw conflict('账户身份已变化');
  rememberEvidence(watch, a.openOrders);
  if (a.openOrders.length) {
    const [open] = a.openOrders;
    if (!watch || a.openOrders.length !== 1 || open.terminal || !sameMaker(maker, open, watch.orderId)) {
      throw conflict('存在本任务以外或身份不明的 KORU 挂单');
    }
  }
  refresh?.(a);
  return { ...a, openOrders: [] };
}

function withinMaker(rt: Runtime, maker: Intent, a: Account) {
  const { owned, job } = rt.book.state;
  const extra = new D(a.positions.GATE).minus(owned.GATE).times(maker.reduceOnly ? -1 : 1);
  return extra.gte(0) && extra.lte(new D(maker.qty).minus(job!.makerFilled!)) &&
    venues.every(v => v === 'GATE' || new D(a.positions[v]).eq(owned[v]));
}

function betweenFills(positions: Account['positions'], before: Account['positions'], after: Account['positions']) {
  return venues.every(v => new D(positions[v]).gte(D.min(before[v], after[v])) &&
    new D(positions[v]).lte(D.max(before[v], after[v])));
}

async function confirmedAccount(rt: Runtime, maker: Intent, previous: Account['positions'], advanced?: (a: Account) => boolean,
  check?: (a: Account) => void, start?: Account['positions']) {
  for (const wait of [0, 150, 350]) {
    if (wait) await rt.pause(wait);
    const a = await liveAccount(rt, maker, check);
    requireCurrent(a, rt.now());
    if (advanced?.(a) && withinMaker(rt, maker, a)) {
      return a; // New maker fills require a new lookup before this snapshot is usable.
    }
    try { requireOwned(rt.book.state, a, rt.now()); return a; }
    catch (error) {
      // During asynchronous reconciliation each leg can reflect a different
      // prefix of this batch. Only an exact final match can release the batch.
      const lag = start && betweenFills(a.positions, start, rt.book.state.owned);
      if (wait === 350 || rt.stopping() || (!lag && venues.some(v => !new D(a.positions[v]).eq(previous[v])))) throw error;
    }
  }
  throw conflict('未确认成交后的持仓');
}

export async function executeMaker(rt: Runtime, price: Pricing, guard: () => void, base: Account, basis: Market) {
  const { book, now, market, link } = rt;
  const job = book.state.job!, { plan } = job, closing = plan.action === 'close';
  if (!isMakerMode(plan.mode)) throw conflict('挂单模式无效');
  const { tif, prefix, label } = MAKER_MODES[plan.mode];
  const marketHedge = usesMarketHedge(plan);
  const api = rt.client();
  if ((!link && !api.subscribe) || !api.cancel) throw conflict('当前连接缺少挂单所需的私有推送或撤单能力');
  const batch = randomUUID();
  const maker: Intent = {
    venue: 'GATE', tif, text: prefix + batch, qty: price.next, price: price.gateLimit!,
    reduceOnly: closing, side: closing ? 'SELL' : 'BUY',
  };
  const limit = price.shortLimit;
  let previous = book.state.owned;
  let disconnected = false, withdrawing = false, closed = false, draining = false;
  let verified: Order | undefined, cancellation: Promise<void> | undefined;
  let cancelInFlight: Promise<void> | undefined;
  let cancelSettled = 0, sendingCancel = false;
  let wake: (() => void) | undefined;
  let exposedAt: number | undefined, expires = price.expiresAt;
  let capacityUsed = new D(0);
  let capacityUpdated = 0;
  let usedDepth = new D(0), usedAt = 0;
  let deadline = 0;
  // A trade feed can start after a REST-only fill. A new transaction ID then
  // calls for another lookup even when the sum of trades is below the REST total.
  let checkedTrades = 0;
  let fast: ReturnType<typeof makerState> | undefined;
  let trackingError: Error | undefined;
  let pendingTrack: Promise<void> | undefined;
  const trades = () => Object.values(book.evidence.pendingTrades);
  // A fully filled order can disappear from open_orders before its final push.
  // This is a consistency requirement for the next exact lookup, never a fill.
  let observed = new D(0);
  const requiredFill = () => D.max(observed, book.evidence.pendingFill);
  const more = () => book.state.job?.pending?.text === maker.text && requiredFill().gt(book.state.job.makerFilled!);
  const needsLookup = () => more() || (book.state.job?.pending?.text === maker.text && trades().length > checkedTrades);
  const readShort = async () => market.readQuote
    ? market.readQuote(plan.short, { fresh: true, capacity: !closing, funding: false })
    : (await market.read(plan.short, true)).short;
  // Only a newly observed fill can start this read. Never reuse the pre-fill tracking snapshot.
  let prefetched: { filled: string; tradeQty?: string; at: number; quote: Promise<Quote | null> } | undefined;
  function prefetch() {
    if (!needsLookup() || prefetched || rt.stopping() || book.evidence.pendingConflict || link?.prices.hedge(plan)) return;
    const cumulative = more(), entries = trades();
    const tradeQty = !cumulative && entries.length === checkedTrades + 1 ? entries[checkedTrades].filled : undefined;
    if (!cumulative && !tradeQty) return;
    if (cumulative) exposedAt ??= now();
    prefetched = { filled: requiredFill().toFixed(), tradeQty, at: now(), quote: readShort().catch(() => null) };
  }
  function observeAccount(a: Account) {
    requireCurrent(a, now());
    if (book.state.job?.pending?.text !== maker.text || !withinMaker(rt, maker, a)) return false;
    const extra = new D(a.positions.GATE).minus(book.state.owned.GATE).times(closing ? -1 : 1);
    if (extra.gt(0)) observed = D.max(observed, new D(book.state.job.makerFilled!).plus(extra));
    if (needsLookup()) { prefetch(); wake?.(); }
    return more();
  }
  function checkInterrupted(a: Account, before: Account['positions']) {
    requireCurrent(a, now());
    const { owned, job } = book.state;
    const sign = closing ? -1 : 1;
    // This poll began before the current writes. A position can reflect an
    // in-flight market order but cannot credit it. Only its original report
    // can do so; a partial or unknown result still stops the batch.
    const end = { ...owned };
    end.GATE = new D(base.positions.GATE).plus(new D(maker.qty).times(sign)).toFixed();
    if (job?.ioc && job.ioc.venue === 'BINANCE') {
      end.BINANCE = new D(owned.BINANCE).minus(new D(job.ioc.qty).times(sign)).toFixed();
    }
    if (!betweenFills(a.positions, before, end)) throw conflict('跟踪时发现无法由本批成交解释的持仓');
    const gate = new D(a.positions.GATE).minus(base.positions.GATE).times(sign);
    observed = D.max(observed, gate);
    if (needsLookup()) { prefetch(); wake?.(); }
  }
  function validateObserved(o: Order) {
    if (new D(o.filled).lt(observed)) throw conflict('原单成交尚不能解释 Gate 持仓变化');
  }
  function startCancel(id: string) {
    if (sendingCancel || cancelInFlight) return;
    sendingCancel = true;
    try {
      cancellation = cancelInFlight = rt.cancelMaker(maker, id).catch(() => {}).finally(() => {
        cancelSettled++;
        cancelInFlight = undefined;
      });
    } finally { sendingCancel = false; }
  }
  const markDrain = (): DrainMark => ({ floor: requiredFill().toFixed(), trades: trades().length, settled: cancelSettled });
  const changed = (mark: DrainMark) => (more() && requiredFill().gt(mark.floor)) || trades().length > mark.trades;
  async function waitForFill(ms: number, mark?: DrainMark) {
    if (mark ? changed(mark) : needsLookup() || fast?.report('pending')?.terminal) return;
    try {
      const signal = new Promise<void>(resolve => {
        wake = () => {
          if (!mark || changed(mark)) resolve();
        };
      });
      // Only the next cancellation retry waits for acknowledgement. A new
      // execution pre-empts both the delay and the outstanding DELETE.
      const delay = ms ? Promise.all([rt.pause(ms), needsLookup() ? undefined : cancelInFlight]) : cancelInFlight;
      await Promise.race([signal, delay]);
    } finally { wake = undefined; }
  }
  const withdraw = () => {
    withdrawing = true;
    wake?.();
    if (!draining && !cancellation && verified && !verified.terminal && book.state.job?.pending?.text === maker.text) {
      startCancel(verified.id);
    }
  };
  const lost = () => { disconnected = true; withdraw(); };
  const notify = (data: unknown, trade: boolean) => {
    if (closed) return;
    try {
      const revision = book.revision;
      capturePush(book, data, trade);
      if (revision !== book.revision || needsLookup()) {
        prefetch();
        wake?.();
      }
    } catch { lost(); }
  };
  if (link) fast = makerState(link, book, base, maker, basis, () => {
    const position = fast?.gatePosition();
    if (position && book.state.job?.pending?.text === maker.text) {
      const increment = new D(position).minus(base.positions.GATE).times(closing ? -1 : 1);
      observed = D.max(observed, increment);
    }
    if (needsLookup()) prefetch();
    if (needsLookup() || fast?.report('pending')?.terminal || book.evidence.pendingConflict) wake?.();
  }, lost);
  const disconnect = fast ? fast.close : await api.subscribe!(book.state.binding!.uid, notify, lost).catch(() => {
    throw conflict('CrossEx 私有委托和成交通道未就绪，请检查权限与连接，未挂单');
  });
  const monitor = () => {
    const s = book.state;
    if (s.job?.pending?.text !== maker.text) return;
    const e = book.evidence;
    if (needsLookup() && wake) { prefetch(); wake(); }
    if (new D(e.pendingFill).gt(s.job.makerFilled!) || gap(s).gt(0)) exposedAt ??= now();
    if (rt.stopping() || s.job.status !== 'running' || e.pendingConflict || book.iocEvidence?.pendingConflict ||
        now() >= deadline || now() >= expires || now() < s.pendingAt! ||
        (exposedAt !== undefined && now() - exposedAt >= MAKER_DUST_MS)) withdraw();
  };
  rt.stopMaker = withdraw;
  // Do not depend on the REST loop returning promptly to initiate cancellation.
  const watchdog = setInterval(monitor, 100);
  const identified = (o: Order) => {
    verified = o;
    if (withdrawing) withdraw();
    validateObserved(o);
    fast?.credit(o);
  };

  // Keep the private generation across the whole read, including parallel
  // prices. A late HTTP response cannot supersede a newer account change.
  async function readPositions(advanced?: (a: Account) => boolean) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const version = fast?.revision;
      const a = await confirmedAccount(rt, maker, previous, advanced, fast?.checkRest,
        marketHedge && fast ? base.positions : undefined);
      if (version === fast?.revision || more()) return { a, version };
    }
    throw conflict('账户读取期间专户持续变化，请核对归属');
  }

  async function hedge() {
    const maxSlices = marketHedge ? 8 : 1;
    for (let slice = 0; slice < maxSlices; slice++) {
      const delta = gap(book.state);
      if (delta.isZero()) {
        if (!needsLookup()) { exposedAt = undefined; prefetched = undefined; }
        return;
      }
      if (delta.lt(0) || delta.gt(maker.qty) || book.state.job?.ioc) throw conflict('对冲进度异常，未追加委托');
      exposedAt ??= now();
      const early = slice === 0 ? prefetched : undefined;
      if (slice === 0) prefetched = undefined;
      // The hint can only qualify a quote. The signed quantity always comes from
      // the verified ledger gap, never from adding trades to a cumulative fill.
      const confirmed = book.state.job!.makerFilled!;
      const usable = early && (early.tradeQty
        ? new D(confirmed).minus(early.filled).eq(early.tradeQty)
        : early.filled === confirmed) && now() >= early.at && now() - early.at < MAKER_DUST_MS;
      async function getQuote() {
        if (!early || !usable) return readShort();
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const expiry = new Promise<null>(resolve => {
            timer = setTimeout(() => resolve(null), early.at + MAKER_DUST_MS - now());
          });
          return await Promise.race([early.quote, expiry]);
        } finally { clearTimeout(timer); }
      }
      const ready = link?.prices.hedge(plan);
      const readAccount = () => readPositions(observeAccount);
      const reserved = marketHedge && ready && !fast?.account() ? fast?.dispatch() : undefined;
      const snapshot = () => fast ? fast.waitAccount(more).then(a => a || more() ? undefined : readAccount()) : readAccount();
      const [quote, checked] = reserved ? [ready, undefined] : await Promise.all([ready ?? getQuote(), snapshot()]);
      // An unseen trade ID prompts rechecking, but may already be included in
      // this report. Only a higher bound can defer a verified, position-matched hedge.
      if (more()) return;
      let q = link?.prices.hedge(plan) ?? (ready || !quote || (usable && (now() < early.at || now() - early.at >= MAKER_DUST_MS ||
        quote.at < early.at || !freshHedgeQuote(quote, plan, now())))
        ? await readShort() : quote);
      if (more()) return;
      const verifiedAccount = checked ? (checked.version === fast?.revision ? checked.a : undefined) : fast?.account();
      let latest = reserved ? { a: undefined, version: fast?.revision } :
        verifiedAccount ? { a: verifiedAccount, version: fast?.revision } : await readAccount();
      if (more()) return;
      q = link?.prices.hedge(plan) ?? q;
      const origin = q;
      // A prior hedge may already have consumed the best levels in this frame.
      // A later increment or split slice cannot spend the same displayed shares twice.
      if (link && q.at <= usedAt && usedDepth.gt(0)) {
        let left = usedDepth;
        const side = closing ? 'asks' : 'bids';
        const levels: Quote['bids'] = [];
        for (const [px, size] of q[side]) {
          const consumed = D.min(left, size);
          left = left.minus(consumed);
          if (consumed.lt(size)) levels.push([px, new D(size).minus(consumed).toFixed()]);
        }
        if (!levels.length) throw conflict((marketHedge ? '上笔市价对冲' : '上笔 IOC') + '已用尽该帧深度，请核对残腿');
        q = { ...q, [side]: levels, [closing ? 'ask' : 'bid']: levels[0][0] };
      } else usedDepth = new D(0);
      const bound = marketHedge ? null : makerHedgeLimit(q, plan, maker.price, limit!);
      if (q.capacityAt > capacityUpdated) capacityUsed = new D(0);
      const qty = marketHedge ? marketHedgeSize(q, plan, delta.toFixed()) : hedgeSize(q, plan, delta.toFixed(), bound!);
      if (qty === '0') return;
      if (reserved && !closing && !reserved.openBlocked) {
        // A new balance may already reflect frozen Gate IM or the previous
        // hedge. Resolve potential double counting only with matched holdings.
        const need = marketHedgeDebit(q, plan, reserved, qty, q.bid);
        if (need && new D(reserved.available).lt(need)) {
          latest = await readAccount();
          if (more()) return;
        }
      }
      const actual = latest.a && (fast?.restrict(latest.a) ?? latest.a);
      const risk = actual ?? reserved;
      if (!risk) throw conflict('缺少本批对冲账户授权');
      const capPrice = marketHedge ? q.bid! : bound!;
      const guardHedge = () => {
        if (trackingError) throw trackingError;
        fast?.guard();
        if (latest.version !== fast?.revision) throw conflict('对冲临发前专户状态已变化');
        link?.prices.guard(origin);
        const dispatchRisk = actual ?? fast?.dispatch();
        if (actual) requireOwned(book.state, actual, now());
        if (!dispatchRisk) throw conflict('本批市价对冲授权已失效');
        if (rt.stopping() || book.state.job?.id !== job.id || book.evidence.pendingConflict || book.evidence.pendingReads ||
            now() < exposedAt! || now() - exposedAt! >= 10_000 || !gap(book.state).eq(delta)) {
          throw conflict('即时对冲窗口或委托证据已失效');
        }
        const errors = marketHedge
          ? checkMarketHedge(q, plan, now(), qty, dispatchRisk)
          : checkHedge(q, plan, now(), qty, bound!, actual);
        if (errors.length) throw conflict(errors[0]);
        if (!closing && link && q.capacity !== null && capacityUsed.plus(new D(qty).times(D.max(q.mark!, q.bid!, capPrice))).gt(q.capacity)) {
          throw conflict('空腿本批可用开仓容量不足');
        }
      };
      previous = book.state.owned;
      const hedgeIntent: Intent = marketHedge
        ? {
          venue: plan.short, orderType: 'MARKET', tif: 'IOC',
          text: 'koru-i-' + batch + '-' + randomBytes(8).toString('hex'),
          price: '', qty, side: closing ? 'BUY' : 'SELL', reduceOnly: closing,
        }
        : {
          venue: plan.short, tif: 'IOC',
          text: 'koru-i-' + batch + '-' + randomBytes(8).toString('hex'),
          price: bound!, qty, side: closing ? 'BUY' : 'SELL', reduceOnly: closing,
        };
      const ack = await send(rt, 'ioc', hedgeIntent, guardHedge);
      const confirmedIoc = ack && fast ? await fast.waitReport('ioc', 65) : undefined;
      const result = await finishOrder(rt, 'ioc', false, undefined, confirmedIoc);
      fast?.credit(result);
      if (!new D(result.filled).eq(qty)) {
        throw conflict((marketHedge ? '市价对冲' : 'IOC') + ' 未足额成交，已停止追单，请核对残腿');
      }
      usedDepth = usedDepth.plus(qty);
      usedAt = Math.max(q.at, result.at, usedAt);
      if (!closing) {
        if (marketHedge) fast?.debit(q, risk, result);
        capacityUsed = capacityUsed.plus(new D(qty).times(D.max(q.mark!, q.bid!, capPrice, result.average ?? capPrice)));
        capacityUpdated = now();
      }
      if (gap(book.state).isZero()) {
        if (!needsLookup()) exposedAt = undefined;
        return;
      }
      if (rt.stopping() || more()) return;
    }
  }

  try {
    deadline = Math.min(now() + MAKER_TTL_MS, job.validUntil);
    const ack = await send(rt, 'pending', maker, () => {
      guard();
      if (withdrawing || now() >= deadline) throw conflict('私有连接或挂单授权失效');
    });
    if (!ack) fast?.invalidate();
    let nextTrack = now() + 1000;
    let final: Order | undefined, fetched: Order | undefined;
    for (let round = 0; round < 80; round++) {
      let terminalPush: Order | undefined;
      const checkedAt = now();
      if (gap(book.state).isZero()) previous = book.state.owned;
      monitor();
      prefetch();
      if (trackingError) throw trackingError;
      if (withdrawing) {
        await pendingTrack;
        if (trackingError) throw trackingError;
        // A single online drain owns every cancellation retry and any late fills.
        // If a hedge fails, continue checking the maker, never retry that hedge.
        draining = true;
        const failures: unknown[] = [];
        final = await finishOrder(rt, 'pending', !!cancellation, {
          cancel: startCancel, inFlight: () => cancelInFlight, validate(o) { validateObserved(o); fast?.credit(o); }, needsLookup, wait: waitForFill,
          pushed: () => more() ? fast?.report('pending') : undefined,
          mark: markDrain, changed, settled: () => cancelSettled,
          async onLive(tradeCount) {
            checkedTrades = tradeCount;
            if (failures.length) return;
            if (gap(book.state).gt(0)) exposedAt ??= checkedAt;
            try { await hedge(); } catch (error) { failures.push(error); }
          },
        });
        if (failures.length) throw failures[0];
      } else {
        try {
          // The outstanding account read may have overtaken the parallel detail.
          // Refresh a superseded same-order snapshot, never discard a conflict.
          if (!fetched && fast) {
            const pushed = await fast.waitReport('pending', !round || needsLookup() ? 65 : 0);
            if (pushed && new D(pushed.filled).gte(requiredFill()) &&
                (pushed.terminal || more() || now() - pushed.at < 1500)) {
              fetched = pushed;
              checkedTrades = trades().length;
              if (pushed.terminal) terminalPush = pushed;
            }
          }
          if (!fetched && pendingTrack) await pendingTrack;
          if (trackingError) throw trackingError;
          if (!fetched && observed.gt(book.state.job!.makerFilled!)) {
            checkedTrades = trades().length;
            fetched = await lookupOrder(rt, 'pending');
          }
          const e = book.evidence;
          if (fetched && !e.pendingConflict && sameMaker(maker, fetched, e.pendingId) &&
              (new D(fetched.filled).lt(requiredFill()) || fetched.at < e.pendingUpdate || trades().length > checkedTrades)) {
            fetched = undefined;
            terminalPush = undefined;
            prefetched = undefined;
            prefetch();
          }
          if (!fetched) {
            if (pendingTrack) await pendingTrack;
            if (trackingError) throw trackingError;
            checkedTrades = trades().length;
          }
          const report = await readOrder(rt, 'pending', identified, fetched, () => !!cancellation || !!terminalPush, !!terminalPush);
          if (report.terminal) final = report;
        } catch {
          // A missing or older snapshot cannot authorize a hedge or continued quoting.
          // Cancel and query the same identity, including any late fills, on the next pass.
          lost();
          continue;
        } finally { fetched = undefined; }
      }
      if (gap(book.state).gt(0)) exposedAt ??= checkedAt;
      monitor();
      if (!rt.stopping()) await hedge();
      // A terminal push may arrive before an IOC, concurrent trade or cancel.
      // Keep the Gate intent and all vetoes until that work has been drained.
      if (terminalPush && !withdrawing && !needsLookup() && fast?.report('pending') === terminalPush) {
        if (pendingTrack) await pendingTrack;
        if (trackingError) throw trackingError;
        if (withdrawing || needsLookup() || fast?.report('pending') !== terminalPush) continue;
        const report = await readOrder(rt, 'pending', identified, terminalPush, () => !!cancellation);
        if (report.terminal) final = report;
      }
      if (final) break;
      if (needsLookup() || withdrawing || terminalPush) continue;
      if (!pendingTrack && now() >= nextTrack) {
        // Keep ownership of the interrupted read through settlement. A verified
        // Binance increment may pre-empt it, never the next batch.
        const interrupted = new Promise<null>(resolve => {
          wake = () => { if (needsLookup() || withdrawing) resolve(null); };
        });
        const revision = fast?.revision, before = book.state.owned, readStart = fast?.debitCount;
        let raw: Account | undefined, interruptedRead = false;
        const account = liveAccount(rt, maker, a => {
          fast?.checkRest(a, readStart);
          raw = a;
        }).then(a => {
          if (!interruptedRead && !observeAccount(a)) requireOwned(book.state, a, now());
          return a;
        });
        const tracking = Promise.all([link ? link.prices.read(market, plan) : market.read(plan.short, true), account]);
        const result = await Promise.race([interrupted, tracking]).finally(() => { wake = undefined; });
        if (!result) {
          const pushed = marketHedge && !withdrawing && needsLookup() && await fast?.waitIncrement();
          if (pushed && !withdrawing && new D(pushed.filled).gte(requiredFill()) && link?.prices.hedge(plan)) {
            interruptedRead = true;
            // The old response can veto writes but cannot replenish the budget
            // or replace the new ledger with pre-fill quantities.
            pendingTrack = account.then(a => {
              fast!.audit(raw!);
              checkInterrupted(a, before);
            }).catch(() => {
              trackingError = conflict('跟踪期间专户状态异常，请核对挂单与实仓');
              withdraw();
            }).finally(() => { pendingTrack = undefined; });
            nextTrack = now() + 1000;
            continue;
          }
          // Overlap the exact lookup with the outstanding private read. Both must settle
          // before applying a fill. The hedge still needs a subsequent position snapshot.
          const query = needsLookup() && !withdrawing;
          if (query) checkedTrades = trades().length;
          const [prior, detail] = await Promise.allSettled([account, query ? lookupOrder(rt, 'pending') : undefined]);
          if (prior.status === 'rejected') throw prior.reason;
          if (!needsLookup() || !withinMaker(rt, maker, prior.value)) requireOwned(book.state, prior.value, now());
          if (detail.status === 'rejected') lost();
          else fetched = detail.value;
          continue;
        }
        const [prior, a] = result;
        const m = link?.prices.latest(prior, plan) ?? prior;
        if (needsLookup() && withinMaker(rt, maker, a)) continue;
        requireOwned(book.state, a, now());
        if (revision !== fast?.revision) withdraw();
        if (withdrawing) continue;
        const remaining = new D(maker.qty).minus(book.state.job!.makerFilled!).plus(gap(book.state));
        if (!trackMaker(m, plan, now(), fast?.restrict(a) ?? a, maker.price, limit, remaining.toFixed(), job.startOwned ?? '0')) {
          withdraw();
          continue;
        }
        if (fast && revision !== undefined && raw) fast.refresh(raw, revision, m);
        expires = Math.min(a.at + 6000, ...[m.gate, m.short].map(q =>
          Math.min(q.at + 6000, q.ruleAt + 30_000, q.markAt + 12_000, closing ? Infinity : q.capacityAt + 6000)));
        nextTrack = now() + 1000;
      }
      if (!withdrawing) await waitForFill(500);
    }
    if (pendingTrack) await pendingTrack;
    if (trackingError) throw trackingError;
    if (!final) throw conflict('Gate 回报频率异常，已停止挂单');
    if (!matched(book.state.owned, plan.short)) {
      throw conflict('存在未对冲零头或残腿，请使用一键平衡、继续等价差补对冲或到 CrossEx 处理后核对');
    }
    fast?.guard();
    if (marketHedge && fast && !withdrawing && !disconnected && !fast.account()) {
      await fast.waitAccount(() => withdrawing || rt.stopping());
    }
    if (!fast?.account() || withdrawing || disconnected) await readPositions();
    fast?.guard();
    if (final.rejection || ['FAIL', 'REJECT'].includes(final.status)) {
      return { pause: true, message: final.rejection ?? (tif === 'RPI'
        ? 'Gate 拒绝 RPI 挂单，请核对做市权限，未切换模式' : 'Gate 拒绝普通 Maker 挂单，请核对原单，未切换模式') };
    }
    if (disconnected || rt.stopping()) return { pause: true, message: '私有连接中断或服务停止，余单已核实，计划暂停' };
    if (!withdrawing && new D(final.filled).lt(maker.qty)) return { pause: true, message: 'Gate ' + label + ' 提前结束，已核对成交，请检查原单' };
    return { pause: false, message: label + ' 余单及成交已核实，按间隔重算剩余数量和价格' };
  } catch (error) {
    withdraw();
    await pendingTrack;
    await cancellation;
    if (book.state.job?.pending) {
      if (draining) throw conflict('Gate ' + label + ' 余单未核清，请立即到 CrossEx 按原号查撤');
      try { await finishOrder(rt, 'pending', !!cancellation); }
      catch { throw conflict('Gate ' + label + ' 余单未核清，请立即到 CrossEx 按原号查撤'); }
    }
    if (!book.state.job?.pending && !book.state.job?.ioc && !book.blocked && !matched(book.state.owned, plan.short)) {
      const residual = gap(book.state);
      const settled = book.state.job?.lastOrders.find(o => o.text === maker.text && o.terminal && o.venue === 'GATE');
      const average = settled?.average;
      if (residual.gt(0) && average && new D(average).gt(0)) {
        try {
          book.update(s => {
            s.job!.pendingHedge = {
              batchId: batch,
              gateFilled: residual.toFixed(),
              gateAvgPrice: average,
              hedgedQty: '0',
              startedAt: now(),
              attempts: 0,
              consecutiveRejects: 0,
              lastKind: 'partial',
              lastReason: label + ' 对冲中止留下残腿，可一键平衡或继续等价差补对冲',
            };
          });
        } catch { /* preserve original error */ }
      }
    }
    throw error;
  } finally {
    closed = true;
    clearInterval(watchdog);
    rt.stopMaker = undefined;
    await cancellation;
    disconnect();
  }
}
