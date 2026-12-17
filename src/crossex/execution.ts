import { randomUUID } from 'node:crypto';
import { ContractError } from '../contracts.ts';
import { OrderEvidence, OrderRejected } from './client.ts';
import { D, isFlat, matched, requireCurrent, requireOwned, requirePlan } from './guards.ts';
import { conflict, flat, type Book, type Ledger } from './ledger.ts';
import type { MarketFeed } from './market.ts';
import { checkHedge, pricePlan } from './pricing.ts';
import type { CrossExClient, Intent, Job, Order, Trade } from './types.ts';

export interface Runtime {
  book: Book;
  market: MarketFeed;
  client: (guard?: () => void) => CrossExClient;
  now: () => number;
  pause: (ms: number) => Promise<void>;
}

export function transition(state: Ledger, status: Job['status'], message: string, now: number) {
  const job = state.job!;
  job.status = status;
  job.message = message;
  job.updatedAt = now;
  job.nextAt = status === 'running' ? now + job.plan.intervalSec * 1000 : null;
}
export function markRestart(book: Book, now: number) {
  if (book.state.inBatch || book.state.job?.status === 'running') {
    book.update(s => transition(s, s.inBatch ? 'review' : 'paused', '服务已重启，核对后手动继续', now));
  }
}

function recordTerminal(book: Book, order: Order, now: number) {
  const current = book.state, intent = current.job?.pending;
  if (!intent || !order.terminal || order.text !== intent.text || order.venue !== intent.venue
    || order.side !== intent.side || order.reduceOnly !== intent.reduceOnly
    || !new D(order.qty).eq(intent.qty) || !new D(order.price).eq(intent.price)
    || !new D(order.filled).gte(current.pendingFill) || new D(order.filled).gt(intent.qty)
    || !Number.isSafeInteger(order.at) || order.at < (current.pendingUpdate ?? 0)
    || (current.pendingId !== null && current.pendingId !== order.id)) {
    throw conflict('委托身份、数量或回执与本地记录不符，请人工核对');
  }
  book.update(s => {
    const job = s.job!;
    const filled = new D(order.filled);
    s.owned[order.venue] = new D(s.owned[order.venue]).plus(order.side === 'BUY' ? filled : filled.neg()).toFixed();
    job.pending = null;
    s.pendingId = null;
    s.pendingFill = '0';
    s.pendingAt = null;
    s.pendingUpdate = 0;
    s.orderEvidence = false;
    job.lastOrders = [order, ...job.lastOrders].slice(0, 20);
    job.updatedAt = now;
    if (order.venue !== 'GATE' && filled.gt(0)) {
      job.done = filled.plus(job.done).toFixed();
      job.batches++;
    }
  }, undefined, order);
}

// Both the normal flow and a restart use this same one-way settlement. Never resubmit on a missing answer.
async function resolvePending(runtime: Runtime, client: CrossExClient): Promise<Order> {
  const intent = runtime.book.state.job!.pending!;
  for (let i = 0; i < 3; i++) {
    if (i) await runtime.pause(i * 250);
    const order = await client.lookup(intent, runtime.book.state.pendingId).catch(error => {
      if (error instanceof OrderEvidence) runtime.book.update(s => { s.orderEvidence = true; });
      throw error;
    });
    if (order?.terminal) {
      recordTerminal(runtime.book, order, runtime.now());
      return order;
    }
    if (order) {
      // A later zero-fill report cannot supersede previously observed execution evidence.
      const { pendingFill, pendingId, pendingUpdate = 0 } = runtime.book.state;
      if ((pendingId && order.id !== pendingId) || new D(order.filled).lt(pendingFill)
        || !Number.isSafeInteger(order.at) || order.at < pendingUpdate) throw conflict('委托回报与先前成交证据矛盾');
      if (!pendingId || new D(order.filled).gt(pendingFill) || order.at > pendingUpdate) runtime.book.update(s => {
        s.pendingId = order.id;
        s.pendingFill = order.filled;
        s.pendingUpdate = order.at;
      });
    }
  }
  throw conflict('委托结果未确认，请按原编号核对，未重发');
}

async function submit(runtime: Runtime, client: CrossExClient, intent: Intent) {
  const { book, now } = runtime;
  book.update(s => {
    s.inBatch = true;
    s.job!.pending = intent;
    s.job!.updatedAt = now();
    s.pendingAt = s.job!.updatedAt;
    s.pendingUpdate = 0;
    s.orderEvidence = false;
    s.job!.message = '核对 ' + intent.venue + ' 委托';
    s.pendingId = null;
    s.pendingFill = '0';
  });
  let id: string | undefined;
  try {
    id = await client.place(intent);
  } catch (error) {
    if (error instanceof OrderRejected) {
      book.update(s => { s.job!.pending = null; s.pendingAt = null; });
      throw conflict(error.message);
    }
    if (error instanceof OrderEvidence) book.update(s => { s.orderEvidence = true; });
    // A disconnected POST may already have filled. Its original text is durable.
  }
  if (id) book.update(s => { s.pendingId = id; });
  return resolvePending(runtime, client);
}

export async function reconcile(runtime: Runtime) {
  const { book, now } = runtime;
  const client = runtime.client();
  if (book.state.job?.pending) await resolvePending(runtime, client);
  // Read after lookup, never settle a pending order from a position delta alone.
  const account = await client.account();
  requireCurrent(account, now());
  if (account.uid !== book.state.binding?.uid) throw conflict('账户身份不符');
  requireOwned(book.state, account, now());
  if (!matched(book.state.owned, book.state.job!.plan.short)) throw conflict('存在残腿，请在 CrossEx 核实并人工处理至空仓后再交接');
  book.update(s => {
    s.inBatch = false;
    if (s.job!.status === 'review') {
      const complete = new D(s.job!.done).eq(s.job!.plan.qty);
      transition(s, complete ? 'completed' : 'paused', '两腿与委托已核实，未追加委托', now());
    }
  });
}

const SETTLEMENT_DELAY = 120_000;

export function absentAfter(state: Ledger) {
  const at = state.pendingAt;
  return state.job?.status === 'review' && state.inBatch && state.job.pending &&
    !state.pendingId && state.pendingFill === '0' && state.orderEvidence === false &&
    at !== null && Number.isSafeInteger(at) ? at + SETTLEMENT_DELAY : null;
}

// Display reads cannot authorize a fill. A matching row can only narrow recovery:
// persist positive evidence so a later empty lookup can never justify archival.
export function rememberEvidence(book: Book, orders: readonly Order[], trades: readonly Trade[] = []) {
  const { job, orderEvidence, pendingFill, pendingId, pendingUpdate = 0 } = book.state;
  const intent = job?.pending;
  if (!intent) return;
  const seen = orders.filter(row => row.text === intent.text || row.id === pendingId);
  const fills = trades.filter(row => row.text === intent.text || row.orderId === pendingId);
  if (!seen.length && !fills.length) return;
  const ids = new Set([...seen.map(row => row.id), ...fills.flatMap(row => row.orderId ?? [])]);
  const id = pendingId ?? (ids.size === 1 ? [...ids][0] : null);
  // The display window can repeat on every refresh. Use its highest known subtotal, never add it twice.
  const subtotal = fills.reduce((sum, row) => sum.plus(row.qty), new D(0));
  const maximum = D.max(pendingFill, subtotal, ...seen.map(row => row.filled));
  const latest = Math.max(pendingUpdate, ...seen.map(row => row.at));
  if (!orderEvidence || maximum.gt(pendingFill) || latest > pendingUpdate || id !== pendingId) book.update(s => {
    s.orderEvidence = true;
    s.pendingId = id;
    s.pendingFill = maximum.toFixed();
    s.pendingUpdate = latest;
  });
}

// The explicit archive path is unavailable if ANY previous lookup saw a live order,
// an exchange ID or fill. Missing public history, network failures and position deltas
// cannot prove a negative. The original job can never be resumed after archival.
export async function verifyMissing({ book, now, client, pause }: Runtime, text: unknown) {
  const { binding, job, pendingAt } = book.state;
  const after = absentAfter(book.state);
  if (!binding || !job?.pending || job.pending.text !== text || !pendingAt || after === null || now() < after) {
    throw conflict('未决原号不符、仍在等待期或已有受理证据，不能归档');
  }
  const intent = job.pending;
  const verify = async () => {
    const api = client();
    if (now() < after || now() - pendingAt > 86_400_000) throw conflict('已超出委托查无核实窗口');
    try { await api.proveMissing(intent, pendingAt); }
    catch (error) {
      if (error instanceof OrderEvidence) book.update(s => { s.orderEvidence = true; });
      throw conflict('无法完整证明原委托未创建，请保留原号并继续核对');
    }
    const account = await api.account();
    rememberEvidence(book, account.openOrders);
    requireCurrent(account, now());
    if (account.uid !== binding.uid || !isFlat(account.positions) || account.at < after) {
      throw conflict('须同一专用账户三份合约全部空仓');
    }
    return account.at;
  };
  const first = await verify();
  await pause(3000);
  const second = await verify();
  if (second - first < 3000 || absentAfter(book.state) !== after || now() - pendingAt > 86_400_000) {
    throw conflict('查无证据不完整或已变化');
  }
  const message = '已人工核实并归档未创建委托 ' + intent.text + '，未补发。两次空仓读取 ' + first + ' / ' + second;
  return {
    message,
    change(s: Ledger) {
      s.job!.pending = null;
      s.pendingAt = null;
      s.inBatch = false;
      transition(s, 'stopped', message + (!isFlat(s.owned) ? '。本地仍有已知成交，请单独确认外部全平。' : ''), now());
    },
  };
}

export async function verifyLeverage({ book, now, client, pause }: Runtime, input: Record<string, unknown>) {
  const { leverage, binding, owned } = book.state;
  if (!leverage || !binding || input.pendingRequestId !== leverage.requestId || input.uid !== binding.uid ||
    !Number.isSafeInteger(leverage.requestedAt) || now() - leverage.requestedAt < SETTLEMENT_DELAY || !isFlat(owned)) {
    throw conflict('杠杆原号或账户不符，或尚未过 120 秒核实等待期');
  }
  const { venue, requestedAt, requestId } = leverage;
  const observed = input.observed;
  if (typeof observed !== 'string' || !/^[1-9]\d{0,2}$/.test(observed)) throw conflict('请先核对实际杠杆');
  const verify = async () => {
    const account = await client().account();
    requireOwned(book.state, account, now());
    if (account.at < requestedAt + SETTLEMENT_DELAY || !new D(account.leverage[venue]).eq(observed)) {
      throw conflict('实际杠杆已变化，请重新核对');
    }
    return account.at;
  };
  const first = await verify();
  await pause(3000);
  const second = await verify();
  if (second - first < 3000) throw conflict('两次杠杆回读间隔不足');
  return '杠杆请求 ' + requestId + ' 已人工核实，' + venue + ' 当前 ' + observed + ' 倍，未重发。两次回读 ' + first + ' / ' + second;
}

// Delayed position snapshots can be empty immediately after a fill. A regular reconciliation
// never erases ownership. Only an explicit handoff with two independent, flat reads may do so.
export async function verifyHandoff({ book, now, client, pause }: Runtime) {
  const { job, owned, binding } = book.state;
  if (!job || job.pending || job.status === 'running' || isFlat(owned)) throw conflict('请先停止计划并查清全部在途委托');
  const api = client();
  const flatRead = async () => {
    const snapshot = await api.account();
    requireCurrent(snapshot, now());
    if (snapshot.uid !== binding?.uid || !isFlat(snapshot.positions)) throw conflict('尚未核实三个合约全部平仓');
    return snapshot.at;
  };
  if (now() - job.updatedAt < 10_000) throw conflict('成交或任务刚有变化，请等待至少 10 秒再交接');
  const first = await flatRead();
  await pause(3000);
  const second = await flatRead();
  if (second - first < 3000) throw conflict('两次空仓现场间隔不足');
  return (s: Ledger) => {
    s.inBatch = false;
    s.owned = flat();
    transition(s, 'stopped', '已人工确认外部全平，空仓复核时间 ' + first + ' / ' + second, now());
  };
}

export async function executeBatch(runtime: Runtime) {
  const { book, market, client, now } = runtime;
  const job = book.state.job!;
  const { plan } = job, closing = plan.action === 'close';
  const sameJob = () => book.state.job?.id === job.id && book.state.job.status === 'running';
  const requireWindow = () => {
    if (!Number.isSafeInteger(job.validUntil) || now() >= job.validUntil || now() < job.validUntil - 86_400_000) {
      throw conflict('本次确认已满 24 小时或时钟异常，已暂停。继续执行须重新确认');
    }
  };
  try {
    requireWindow();
    if (book.state.inBatch || job.pending) throw conflict('上批尚未结清');
    const [snapshot, account] = await Promise.all([market.read(plan.short, true), client().account()]);
    if (!sameJob()) return;
    requireWindow();
    requirePlan(book.state, account, plan, now(), job.done);
    const price = pricePlan(snapshot, plan, now(), account, job.done);
    if (price.waitForSpread) {
      book.update(s => transition(s, 'running', '等待最低价差，下次按间隔复查', now()));
      return;
    }
    if (price.errors.length || !price.gateLimit || !price.shortLimit) throw conflict(price.errors[0] ?? '本批未取得保护价');
    const started = now(), qty = price.next;
    const text = () => 'koru-' + randomUUID();
    const gate = await submit(runtime, client(() => {
      requireWindow();
      requirePlan(book.state, account, plan, now(), job.done);
      if (!sameJob() || now() >= price.expiresAt) throw conflict('首腿发送条件失效');
    }), { venue: 'GATE', side: closing ? 'SELL' : 'BUY', qty, price: price.gateLimit, reduceOnly: closing, text: text() });
    if (new D(gate.filled).isZero()) {
      book.update(s => {
        s.inBatch = false;
        if (s.job!.status === 'running') transition(s, 'paused', 'Gate 限价全成或撤单未成交，已暂停', now());
      });
      return;
    }
    if (!new D(gate.filled).eq(qty)) throw conflict('Gate 全成或撤单异常部分成交，请核对残腿');

    // No new batches after pause/stop. Finish only the exact hedge of this confirmed Gate fill.
    const [fresh, updated] = await Promise.all([market.read(plan.short, true), client().account()]);
    const guardHedge = () => {
      requireOwned(book.state, updated, now());
      if (now() - started >= 10_000 || now() < started) throw conflict('首腿成交后已超过即时对冲窗口');
      const errors = checkHedge(fresh, plan, now(), qty, price.shortLimit!, updated);
      if (errors.length) throw conflict(errors[0]);
      if (!closing) {
        if (updated.openBlocked || !new D(updated.leverage[plan.short]).eq(plan.shortLeverage)) throw conflict('空腿账户风险或杠杆已变化');
      }
    };
    guardHedge();
    const hedge = await submit(runtime, client(guardHedge),
      { venue: plan.short, side: closing ? 'BUY' : 'SELL', qty, price: price.shortLimit, reduceOnly: closing, text: text() });
    if (!new D(hedge.filled).eq(qty)) throw conflict('对冲腿未足额成交，请核对残腿');
    requireOwned(book.state, await client().account(), now());
    book.update(s => {
      s.inBatch = false;
      if (new D(s.job!.done).eq(plan.qty)) transition(s, 'completed', '计划已完成，两腿成交与持仓已核对', now());
      else if (s.job!.status === 'running') transition(s, 'running', '本批已核对，等待下一批', now());
      else transition(s, s.job!.status, '在途批次已核对，不再追加委托', now());
    });
  } catch (error) {
    const reason = error instanceof ContractError ? error.message : '账户、盘口或委托暂时无法核实';
    if (book.state.inBatch) book.update(s => transition(s, 'review', reason + '。请核对实际持仓和未决委托', now()));
    else if (sameJob()) book.update(s => transition(s, 'paused', reason, now()));
  }
}
