import { randomBytes, randomUUID } from 'node:crypto';
import { OrderEvidence, OrderRejected } from './client.ts';
import { capturePush, rememberEvidence, validateReport, watchEvidence } from './evidence.ts';
import type { Runtime } from './execution.ts';
import { D, matched, requireCurrent, requireOwned } from './guards.ts';
import { conflict, emptyEvidence, venues, type Ledger } from './ledger.ts';
import { checkHedge, hedgeSize, rpiHedgeLimit, trackRpi, type Pricing } from './pricing.ts';
import { RPI_DUST_MS, RPI_TTL_MS, type Account, type Intent, type Order } from './types.ts';

type Slot = 'pending' | 'ioc';
const gap = (s: Ledger) => {
  const plan = s.job!.plan;
  return new D(s.owned.GATE).plus(s.owned[plan.short]).times(plan.action === 'open' ? 1 : -1);
};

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
    job.updatedAt = now();
    if (slot === 'pending') {
      if (s.inBatch || job.pending || job.ioc) throw conflict('上批尚未核清');
      s.inBatch = true;
      job.makerFilled = '0';
      s.pendingAt = job.updatedAt;
      Object.assign(s, emptyEvidence());
      job.message = 'Gate RPI 挂单，按已成交股数对冲';
    } else {
      if (!s.inBatch || job.ioc || gap(s).lt(intent.qty)) throw conflict('对冲数量或原号已变化');
      s.iocEvidence = emptyEvidence();
      job.message = '核对 ' + intent.venue + ' IOC 对冲';
    }
    job[slot] = intent;
  });
  const watch = watchEvidence(book, slot)!;
  let id: string | undefined;
  try {
    id = await api.place(intent, watch);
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
}

function sameMaker(intent: Intent, order: Order, id: string | null) {
  return intent.tif === 'RPI' && intent.venue === 'GATE' && order.tif === 'RPI' && order.venue === 'GATE' &&
    order.id === id && order.text === intent.text && order.side === intent.side && order.reduceOnly === intent.reduceOnly &&
    new D(order.qty).eq(intent.qty) && new D(order.price).eq(intent.price);
}

// Only exact, authenticated REST order reports authorize changes to owned quantities.
// A maker can credit several increments. Its final report credits only the remaining delta.
// Each IOC credits its terminal quantity once, never the requested amount.
function applyReport({ book, now }: Runtime, slot: Slot, order: Order) {
  validateReport(book, order, slot);
  const maker = slot === 'pending';
  const delta = new D(order.filled).minus(maker ? book.state.job!.makerFilled! : '0');
  if (delta.lt(0) || (!maker && delta.gt(gap(book.state)))) throw conflict('成交回退或对冲量超出未配对数量');
  if (!order.terminal && (!maker || delta.isZero())) return;
  book.update(s => {
    const job = s.job!;
    s.owned[order.venue] = new D(s.owned[order.venue]).plus(order.side === 'BUY' ? delta : delta.neg()).toFixed();
    job.updatedAt = now();
    if (maker) {
      job.makerFilled = order.filled;
      if (order.terminal && new D(order.filled).gt(0)) job.batches++;
    } else {
      job.done = new D(job.done).plus(delta).toFixed();
      job.message = 'IOC 已核实，继续核对 Gate 成交';
    }
    if (order.terminal) {
      job.lastOrders = [order, ...job.lastOrders].slice(0, 20);
      clearIntent(s, slot);
    }
  }, undefined, order.terminal ? order : undefined);
}

async function readOrder(rt: Runtime, slot: Slot, identified?: (order: Order) => void) {
  const { book } = rt, watch = watchEvidence(book, slot)!;
  const order = await rt.client().lookup(watch.intent, watch.orderId, watch);
  if (!order) throw conflict('未查到原委托，禁止重发');
  rememberEvidence(watch, [order]);
  if (slot === 'pending') {
    if (!sameMaker(watch.intent, order, watch.orderId)) throw new OrderEvidence();
    // A crash during a read or conflicting fill amounts veto accounting. They do
    // not invalidate a unique live identity. Conflicting identities veto both.
    if (!book.evidence.pendingIdentityConflict) identified?.(order);
  }
  if (order.terminal) await rt.reads.settle(order.text, () => applyReport(rt, slot, order));
  else applyReport(rt, slot, order);
  return order;
}

// A successful DELETE only acknowledges the request. A terminal lookup and evidence fence
// are mandatory even if the account is flat. A fresh live report is required for a retry.
async function finishOrder(rt: Runtime, slot: Slot, cancelSent = false, onLive?: () => Promise<void>) {
  let cancels = Number(cancelSent);
  const maxCancels = onLive ? 3 : 2;
  const lastAttempt = onLive ? 4 : 2;
  for (let attempt = 0; attempt <= lastAttempt; attempt++) {
    if (attempt) await rt.pause(200 * attempt);
    let active: Order | undefined;
    let confirmed = false;
    try {
      const order = await readOrder(rt, slot, o => { if (!o.terminal) active = o; });
      if (order.terminal) return order;
      confirmed = true;
    } catch (error) {
      if (attempt === lastAttempt && !active) throw error;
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
    const shouldCancel = active && cancels < maxCancels && (!cancelSent || attempt > 0);
    if (active && shouldCancel) {
      await rt.cancelMaker(rt.book.state.job!.pending!, active.id).catch(() => {});
      cancels++;
    }
    if (confirmed && onLive && !rt.stopping()) await onLive();
    if (shouldCancel && attempt === lastAttempt) {
      const last = await readOrder(rt, slot);
      if (last.terminal) return last;
      if (onLive && !rt.stopping()) await onLive();
    }
  }
  throw conflict(slot === 'pending' ? 'RPI 撤单终态未确认，请立即到 CrossEx 核对余单' : 'IOC 终态未确认，未再次对冲');
}

// Re-entry after restart, manual reconcile or a failed batch. Never submit a new order.
export async function recoverRpi(rt: Runtime) {
  try {
    if (rt.book.state.job?.pending) await finishOrder(rt, 'pending');
  } finally {
    if (rt.book.state.job?.ioc) await finishOrder(rt, 'ioc');
  }
}

async function liveAccount(rt: Runtime, maker: Intent): Promise<Account> {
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
  return { ...a, openOrders: [] };
}

function withinMaker(rt: Runtime, maker: Intent, a: Account) {
  const { owned, job } = rt.book.state;
  const extra = new D(a.positions.GATE).minus(owned.GATE).times(maker.reduceOnly ? -1 : 1);
  return extra.gte(0) && extra.lte(new D(maker.qty).minus(job!.makerFilled!)) &&
    venues.every(v => v === 'GATE' || new D(a.positions[v]).eq(owned[v]));
}

async function confirmedAccount(rt: Runtime, maker: Intent, previous: Account['positions'], advanced?: () => boolean) {
  for (const wait of [0, 150, 350]) {
    if (wait) await rt.pause(wait);
    const a = await liveAccount(rt, maker);
    requireCurrent(a, rt.now());
    if (advanced?.() && withinMaker(rt, maker, a)) {
      return a; // New maker fills require a new lookup before this snapshot is usable.
    }
    try { requireOwned(rt.book.state, a, rt.now()); return a; }
    catch (error) {
      if (wait === 350 || rt.stopping() || venues.some(v => !new D(a.positions[v]).eq(previous[v]))) throw error;
    }
  }
  throw conflict('未确认成交后的持仓');
}

export async function executeRpi(rt: Runtime, price: Pricing, guard: () => void) {
  const { book, now, market } = rt;
  const job = book.state.job!, { plan } = job, closing = plan.action === 'close';
  const api = rt.client();
  if (!api.subscribe || !api.cancel) throw conflict('当前连接缺少 RPI 私有推送或撤单能力');
  const batch = randomUUID();
  const maker: Intent = {
    venue: 'GATE', tif: 'RPI', text: 'koru-r-' + batch, qty: price.next, price: price.gateLimit!,
    reduceOnly: closing, side: closing ? 'SELL' : 'BUY',
  };
  const limit = price.shortLimit!;
  let previous = book.state.owned;
  let disconnected = false, withdrawing = false, closed = false, draining = false;
  let verified: Order | undefined, cancellation: Promise<void> | undefined;
  let wake: (() => void) | undefined;
  let exposedAt: number | undefined, expires = price.expiresAt;
  let deadline = 0;
  const withdraw = () => {
    withdrawing = true;
    wake?.();
    if (!cancellation && verified && !verified.terminal && book.state.job?.pending?.text === maker.text) {
      cancellation = rt.cancelMaker(maker, verified.id).catch(() => {});
    }
  };
  const lost = () => { disconnected = true; withdraw(); };
  const notify = (data: unknown, trade: boolean) => {
    if (closed) return;
    try {
      const revision = book.revision;
      capturePush(book, data, trade);
      if (revision !== book.revision) wake?.();
    } catch { lost(); }
  };
  const disconnect = await api.subscribe(book.state.binding!.uid, notify, lost).catch(() => {
    throw conflict('CrossEx 私有委托和成交通道未就绪，请检查权限与连接，未挂单');
  });
  const monitor = () => {
    const s = book.state;
    if (s.job?.pending?.text !== maker.text) return;
    const e = book.evidence;
    if (new D(e.pendingFill).gt(s.job.makerFilled!) || gap(s).gt(0)) exposedAt ??= now();
    if (rt.stopping() || s.job.status !== 'running' || e.pendingConflict || book.iocEvidence?.pendingConflict ||
        now() >= deadline || now() >= expires || now() < s.pendingAt! ||
        (exposedAt !== undefined && now() - exposedAt >= RPI_DUST_MS)) withdraw();
  };
  rt.stopMaker = withdraw;
  // Do not depend on the REST loop returning promptly to initiate cancellation.
  const watchdog = setInterval(monitor, 100);
  const identified = (o: Order) => {
    verified = o;
    if (withdrawing) withdraw();
  };
  const more = () => !!book.state.job?.pending && new D(book.evidence.pendingFill).gt(book.state.job.makerFilled!);

  async function hedge() {
    const delta = gap(book.state);
    if (delta.isZero()) { exposedAt = undefined; return; }
    if (delta.lt(0) || delta.gt(maker.qty) || book.state.job?.ioc) throw conflict('对冲进度异常，未追加委托');
    exposedAt ??= now();
    const [q, a] = await Promise.all([
      market.readQuote ? market.readQuote(plan.short, { fresh: true, capacity: !closing, funding: false }) :
        market.read(plan.short, true).then(m => m.short),
      confirmedAccount(rt, maker, previous, more),
    ]);
    if (more()) return;
    const bound = rpiHedgeLimit(q, plan, maker.price, limit);
    const qty = hedgeSize(q, plan, delta.toFixed(), bound);
    if (qty === '0') return;
    const guardHedge = () => {
      requireOwned(book.state, a, now());
      if (rt.stopping() || book.state.job?.id !== job.id || book.evidence.pendingConflict || book.evidence.pendingReads ||
          now() < exposedAt! || now() - exposedAt! >= 10_000 || !gap(book.state).eq(delta)) {
        throw conflict('即时对冲窗口或委托证据已失效');
      }
      const errors = checkHedge(q, plan, now(), qty, bound, a);
      if (errors.length) throw conflict(errors[0]);
    };
    previous = book.state.owned;
    await send(rt, 'ioc', {
      venue: plan.short, tif: 'IOC', text: 'koru-i-' + batch + '-' + randomBytes(8).toString('hex'),
      price: bound, qty, side: closing ? 'BUY' : 'SELL', reduceOnly: closing,
    }, guardHedge);
    const result = await finishOrder(rt, 'ioc');
    if (!new D(result.filled).eq(qty)) throw conflict('IOC 未足额成交，已停止追单，请核对残腿');
    if (gap(book.state).isZero() && !more()) exposedAt = undefined;
  }

  try {
    deadline = Math.min(now() + RPI_TTL_MS, job.validUntil);
    await send(rt, 'pending', maker, () => {
      guard();
      if (withdrawing || now() >= deadline) throw conflict('RPI 私有连接或挂单授权失效');
    });
    let nextTrack = now() + 1000;
    let final: Order | undefined;
    for (let round = 0; round < 80; round++) {
      const checkedAt = now();
      if (gap(book.state).isZero()) previous = book.state.owned;
      monitor();
      if (withdrawing) {
        await cancellation;
        // A single online drain owns every cancellation retry and any late fills.
        // If a hedge fails, continue checking the maker, never retry that hedge.
        draining = true;
        const failures: unknown[] = [];
        final = await finishOrder(rt, 'pending', !!cancellation, async () => {
          if (failures.length) return;
          if (gap(book.state).gt(0)) exposedAt ??= checkedAt;
          try { await hedge(); } catch (error) { failures.push(error); }
        });
        if (failures.length) throw failures[0];
      } else {
        try {
          const report = await readOrder(rt, 'pending', identified);
          if (report.terminal) final = report;
        } catch {
          // A missing or older snapshot cannot authorize a hedge or continued quoting.
          // Cancel and query the same identity, including any late fills, on the next pass.
          lost();
          continue;
        }
      }
      if (gap(book.state).gt(0)) exposedAt ??= checkedAt;
      monitor();
      if (!rt.stopping()) await hedge();
      if (final) break;
      if (more() || withdrawing) continue;
      if (now() >= nextTrack) {
        const [m, a] = await Promise.all([market.read(plan.short, true), liveAccount(rt, maker)]);
        if (more() && withinMaker(rt, maker, a)) continue;
        requireOwned(book.state, a, now());
        if (withdrawing) continue;
        const remaining = new D(maker.qty).minus(book.state.job!.makerFilled!).plus(gap(book.state));
        if (!trackRpi(m, plan, now(), a, maker.price, limit, remaining.toFixed(), job.startOwned ?? '0')) {
          withdraw();
          continue;
        }
        expires = Math.min(a.at + 6000, ...[m.gate, m.short].map(q =>
          Math.min(q.at + 6000, q.ruleAt + 30_000, q.markAt + 12_000, closing ? Infinity : q.capacityAt + 6000)));
        nextTrack = now() + 1000;
      }
      if (!more() && !withdrawing) {
        try {
          await Promise.race([rt.pause(500), new Promise<void>(resolve => { wake = resolve; })]);
        } finally { wake = undefined; }
      }
    }
    if (!final) throw conflict('RPI 回报频率异常，已停止挂单');
    if (!matched(book.state.owned, plan.short)) {
      const residual = gap(book.state);
      if (residual.gt(0) && !book.state.job?.pending && !book.state.job?.ioc) {
        book.update(s => {
          s.job!.pendingHedge = {
            batchId: batch,
            gateFilled: residual.toFixed(),
            gateAvgPrice: final!.average ?? maker.price,
            hedgedQty: '0',
            startedAt: now(),
            attempts: 0,
            consecutiveRejects: 0,
            lastKind: 'partial',
            lastReason: 'RPI 存在未对冲残腿，可一键平衡或继续等价差补对冲',
          };
        });
      }
      throw conflict('存在未对冲零头或残腿，请使用一键平衡、继续等价差补对冲或到 CrossEx 处理后核对');
    }
    await confirmedAccount(rt, maker, previous);
    if (final.rejection || ['FAIL', 'REJECT'].includes(final.status)) {
      return { pause: true, message: final.rejection ?? 'Gate 拒绝 RPI 挂单，请核对做市权限，未切换模式' };
    }
    if (disconnected || rt.stopping()) return { pause: true, message: '私有连接中断或服务停止，余单已核实，计划暂停' };
    if (!withdrawing && new D(final.filled).lt(maker.qty)) return { pause: true, message: 'Gate RPI 提前结束，已核对成交，请检查原单' };
    return { pause: false, message: 'RPI 余单及成交已核实，按间隔重算剩余数量和价格' };
  } catch (error) {
    withdraw();
    await cancellation;
    if (book.state.job?.pending) {
      if (draining) throw conflict('Gate RPI 余单未核清，请立即到 CrossEx 按原号查撤');
      try { await finishOrder(rt, 'pending', !!cancellation); }
      catch { throw conflict('Gate RPI 余单未核清，请立即到 CrossEx 按原号查撤'); }
    }
    if (!book.state.job?.pending && !book.state.job?.ioc && !book.blocked && !matched(book.state.owned, plan.short)) {
      const residual = gap(book.state);
      if (residual.gt(0)) {
        try {
          book.update(s => {
            s.job!.pendingHedge = {
              batchId: batch,
              gateFilled: residual.toFixed(),
              gateAvgPrice: verified?.average ?? maker.price,
              hedgedQty: '0',
              startedAt: now(),
              attempts: 0,
              consecutiveRejects: 0,
              lastKind: 'partial',
              lastReason: 'RPI 对冲中止留下残腿，可一键平衡或继续等价差补对冲',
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
    disconnect();
  }
}
